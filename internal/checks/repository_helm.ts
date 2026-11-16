// repository.helm lints and renders every Helm chart outside node_modules and
// Test data (Go: repository_helm.go): `helm lint --strict`, then `helm
// template` once with the default values and once per extra values file of
// the chart folder. A chart that does not render and a lint error are errors,
// never Gates; lint warnings are warnings. A chart whose
// dependencies are not vendored under charts/ is blocked, because Helm would
// have to download them.
//
// The Helm binary comes from the toolset volume and runs in the pinned Alpine
// image, with the Snapshot read-only and no network.

import type { Project } from "../discovery/discovery.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { base, clean, dir, join } from "../gocompat/path.ts";
import {
  compareBytes,
  sortStrings,
  trimRight,
  trimSpace,
} from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  type Finding,
  type Limitation,
  NotApplicable,
  StatusBlocked,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
  type ToolRef,
} from "../resultset/types.ts";
import { Alpine, Helm, HelmRunner } from "../toolset/helm.ts";
import { HelmBin, MountPath } from "../toolvolume/toolvolume.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { type Check, register } from "./check.ts";
import {
  redactedOneLineTail,
  redactedTail,
  redactedTitle,
} from "./cut_redacted.ts";
import { lookupRender, renderHelmCharts } from "./helm_render.ts";
import { failedToRun, toolsetUnavailable } from "./helper_result.ts";
import type { Input, Result } from "./input.ts";
import { regularSize } from "./readcap.ts";
import { shownPath, shownWord } from "./shown_text.ts";
import { repoFinding } from "./repo_findings.ts";
import { candidates, readRegular } from "./repo_targets.ts";
import {
  projectImages,
  snapshotMount,
  snapshotPath,
  snapshotToolContainer,
  toolInfo,
} from "./repo_tools.ts";
import { ToolOutputs, UnreadableOutput } from "./tool_output.ts";
import { ruleHelmTemplate } from "./names.ts";
import { csvField } from "./plain_names.ts";
import { appendAll } from "../gocompat/append.ts";

export const helmID = "repository.helm";

const reasonDependenciesNotVendored = "chart_dependencies_not_vendored";

/** reasonValuesFilesNotRendered is the Limitation code for values files no render used. */
export const reasonValuesFilesNotRendered = "helm_values_files_not_rendered";

export const helmCheck: Check = {
  applicability(p, c) {
    if (c.package !== null) {
      return [
        NotApplicable,
        "repository.helm examines the whole project, not one package",
      ];
    }
    if (helmCharts(p).length === 0) {
      return [
        NotApplicable,
        "the project has no Helm chart (a folder with a Chart.yaml) outside node_modules and Test data",
      ];
    }
    return [Applicable, ""];
  },

  images(c) {
    return projectImages(c, HelmRunner);
  },

  // The Helm binary comes from the toolset volume.
  usesToolset(c) {
    return c.package === null;
  },

  run: runHelm,
};

register(helmID, helmCheck);

/**
 * maxChartYamlBytes is the size above which Chart.yaml and requirements.yaml
 * are not read to look for dependencies.
 */
const maxChartYamlBytes = 1 << 20;

/** HelmChart is a chart folder and what is known about it without Helm. */
export interface HelmChart {
  /** dir is project-relative, "." for the project root. */
  dir: string;
  /**
   * values are the names of the extra `values*.yaml` files in the chart
   * folder: every one but values.yaml itself, which is the default.
   */
  values: string[];
  /** missing are the names of dependencies not vendored under charts/. */
  missing: string[];
  /**
   * library says that Chart.yaml has `type: library`: the chart only offers
   * templates to other charts. It is linted and not rendered, because it
   * cannot be installed.
   */
  library: boolean;
  /**
   * subchart says that the chart sits in the `charts` folder of another chart
   * of the project. The parent renders it, so it is neither linted nor
   * rendered on its own.
   */
  subchart: boolean;
  /**
   * otherValues counts the values files that no render uses: `values*.yml`
   * files of the chart folder (Helm reads `.yaml` only) and the `.yaml` and
   * `.yml` files of its `ci` folder whose name holds "values".
   */
  otherValues: number;
}

/** chartFile is the project-relative path of a file in the chart folder. */
export function chartFile(c: HelmChart, name: string): string {
  return c.dir === "." ? name : c.dir + "/" + name;
}

/**
 * templatesPrefix is the project-relative path of the chart's templates
 * folder with a trailing slash, the prefix of every template file.
 */
export function templatesPrefix(c: HelmChart): string {
  return chartFile(c, "templates") + "/";
}

/**
 * isValuesFile says whether a file of a chart folder is rendered as an extra
 * values file: `values*.yaml` but the default `values.yaml` and the schema of
 * the values (`values.schema.yaml`), which holds no values.
 */
function isValuesFile(name: string): boolean {
  return (
    name !== "values.yaml" &&
    name.startsWith("values") &&
    name.endsWith(".yaml") &&
    !name.startsWith("values.schema.")
  );
}

/** isUnrenderedValuesFile says whether a file of a chart folder is a values file that no render uses. */
function isUnrenderedValuesFile(name: string): boolean {
  return (
    name.startsWith("values") &&
    name.endsWith(".yml") &&
    !name.startsWith("values.schema.")
  );
}

/** isCIValuesFile says whether a file of a chart's ci folder is a values file. */
function isCIValuesFile(name: string): boolean {
  return (
    name.includes("values") && (name.endsWith(".yaml") || name.endsWith(".yml"))
  );
}

/**
 * helmCharts returns every folder with a Chart.yaml, in path order. Each file
 * is looked at once, so the work does not grow with the square of the files.
 */
export function helmCharts(p: Project): HelmChart[] {
  const files = new Set(p.files.map((f) => f.path));
  const cands = candidates(p, "repository.helm");
  const names = new Map<string, string[]>();
  for (const f of cands) {
    const d = dir(f.path);
    const list = names.get(d);
    if (list === undefined) {
      names.set(d, [base(f.path)]);
    } else {
      list.push(base(f.path));
    }
  }
  const dirs = cands
    .filter((f) => base(f.path) === "Chart.yaml")
    .map((f) => dir(f.path));
  const chartDirs = new Set(dirs);
  const charts: HelmChart[] = [];
  for (const d of dirs) {
    const own = names.get(d) ?? [];
    const ci = names.get(d === "." ? "ci" : d + "/ci") ?? [];
    const c: HelmChart = {
      dir: d,
      values: own.filter(isValuesFile),
      missing: [],
      library: false,
      subchart: isSubchart(d, chartDirs),
      otherValues:
        own.filter(isUnrenderedValuesFile).length +
        ci.filter(isCIValuesFile).length,
    };
    sortStrings(c.values);
    const meta = readChartMeta(p.root, c, files);
    c.missing = meta.missing;
    c.library = meta.library;
    charts.push(c);
  }
  charts.sort((a, b) => compareBytes(a.dir, b.dir));
  return charts;
}

/**
 * isSubchart says whether the chart folder d is `<parent>/charts/<name>` of
 * another chart folder of the project.
 */
function isSubchart(d: string, chartDirs: ReadonlySet<string>): boolean {
  const charts = dir(d);
  return base(charts) === "charts" && chartDirs.has(dir(charts));
}

/**
 * chartSupportFile returns a function that says whether a project-relative
 * path is a file of a chart that is no Kubernetes resource of its own:
 * Chart.yaml, Chart.lock, a values file or the schema of the values in the
 * chart folder, and every file below the chart's `ci` folder. A call looks at
 * the folders of the path, not at every chart.
 */
export function chartSupportFile(
  charts: readonly HelmChart[],
): (rel: string) => boolean {
  const dirs = new Set(charts.map((c) => c.dir));
  return (rel) => {
    const name = base(rel);
    let at = dir(rel);
    if (
      dirs.has(at) &&
      (name === "Chart.yaml" ||
        name === "Chart.lock" ||
        name.startsWith("values.schema.") ||
        (name.startsWith("values") &&
          (name.endsWith(".yaml") || name.endsWith(".yml"))))
    ) {
      return true;
    }
    // Below a chart's ci folder: a folder of the path is `ci` and its
    // parent is a chart.
    while (at !== "." && at !== "/") {
      if (base(at) === "ci" && dirs.has(dir(at))) {
        return true;
      }
      at = dir(at);
    }
    return false;
  };
}

const dependencies: yaml.Schema = {
  kind: "slice",
  type: `[]struct { Name string "yaml:\\"name\\"" }`,
  elem: {
    kind: "struct",
    type: `struct { Name string "yaml:\\"name\\"" }`,
    fields: [{ name: "name", schema: { kind: "string" } }],
  },
};

const chartSchema: yaml.Schema = {
  kind: "struct",
  type: "struct { APIVersion string; Type string; Dependencies []struct { Name string } }",
  fields: [
    { name: "apiVersion", schema: { kind: "string" } },
    { name: "type", schema: { kind: "string" } },
    { name: "dependencies", schema: dependencies },
  ],
};

const requirementsSchema: yaml.Schema = {
  kind: "struct",
  type: "struct { Dependencies []struct { Name string } }",
  fields: [{ name: "dependencies", schema: dependencies }],
};

interface Dependency {
  name: string;
}

/** ChartMeta is what the files of a chart say about it, without Helm. */
interface ChartMeta {
  missing: string[];
  library: boolean;
}

/**
 * readChartMeta returns the dependencies that the chart declares
 * (Chart.yaml for apiVersion v2, requirements.yaml before) and that are
 * neither an archive `charts/<name>-<version>.tgz` nor a folder
 * `charts/<name>/`, and whether the chart is a library. A file that is too
 * large or does not parse declares nothing: Helm reports that itself.
 */
function readChartMeta(
  root: string,
  c: HelmChart,
  files: ReadonlySet<string>,
): ChartMeta {
  const meta = readYAML(root, chartFile(c, "Chart.yaml"), chartSchema) as
    | { apiVersion: string; type: string; dependencies: Dependency[] | null }
    | undefined;
  if (meta === undefined) {
    return { missing: [], library: false };
  }
  let deps = meta.dependencies ?? [];
  if (meta.apiVersion !== "v2") {
    const req = readYAML(
      root,
      chartFile(c, "requirements.yaml"),
      requirementsSchema,
    ) as { dependencies: Dependency[] | null } | undefined;
    deps = req?.dependencies ?? [];
  }
  return {
    missing: deps.filter((d) => !vendored(c, d.name, files)).map((d) => d.name),
    library: meta.type === "library",
  };
}

/** readYAML decodes a regular file of the Snapshot that is not too large. */
function readYAML(root: string, rel: string, schema: yaml.Schema): unknown {
  const data = readRegular(root, rel, maxChartYamlBytes + 1);
  if (data === undefined || data.length > maxChartYamlBytes) {
    return undefined;
  }
  try {
    return yaml.unmarshal(data, schema);
  } catch {
    return undefined;
  }
}

const versionStart = /^v?[0-9]/;

/** vendored says whether charts/ holds the dependency as an archive or a folder. */
function vendored(
  c: HelmChart,
  name: string,
  files: ReadonlySet<string>,
): boolean {
  if (name === "" || name.includes("/") || name.includes("\\")) {
    return false;
  }
  if (files.has(chartFile(c, "charts/" + name + "/Chart.yaml"))) {
    return true;
  }
  const prefix = chartFile(c, "charts/" + name + "-");
  for (const f of files) {
    if (!f.startsWith(prefix)) {
      continue;
    }
    const rest = f.slice(prefix.length);
    if (
      rest.endsWith(".tgz") &&
      !rest.includes("/") &&
      versionStart.test(rest)
    ) {
      return true;
    }
  }
  return false;
}

/** helmToolRefs records the Helm release and the image it ran in. */
export function helmToolRefs(): ToolRef[] {
  return [
    { name: HelmRunner.name, version: Helm.version, digest: null },
    { name: "alpine", version: Alpine.tag, digest: Alpine.digest },
  ];
}

/** chartPath is the absolute path of a chart folder inside a Helm container. */
function chartPath(d: string): string {
  return d === "." ? snapshotMount : snapshotPath(d);
}

export function helmLintCommand(d: string): string[] {
  return [HelmBin, "lint", "--strict", chartPath(d)];
}

/**
 * helmTemplateCommand renders a chart with its default values, or with one
 * values file of its folder. Every path starts with a slash, so none can read
 * as an option. Helm reads the value of `-f` as a CSV list, so a path with a
 * comma or a double quote is written as one CSV field (plain_names.ts).
 */
export function helmTemplateCommand(d: string, values: string): string[] {
  const cmd = [HelmBin, "template", "jspf", chartPath(d)];
  if (values !== "") {
    cmd.push("-f", csvField(chartPath(d) + "/" + values));
  }
  return cmd;
}

/** helmEnv keeps Helm's cache and config in the container's own /tmp. */
export const helmEnv: Readonly<Record<string, string>> = {
  HOME: "/tmp",
  HELM_CACHE_HOME: "/tmp/helm/cache",
  HELM_CONFIG_HOME: "/tmp/helm/config",
  HELM_DATA_HOME: "/tmp/helm/data",
};

async function runHelm(signal: AbortSignal, input: Input): Promise<Result> {
  const findings: Finding[] = [];
  const limitations: Limitation[] = [];
  const toolRefs = helmToolRefs();
  const res: Result = {
    status: StatusCompleted,
    toolRefs,
    findings,
    limitations,
  };
  if (input.toolsetVolume === "") {
    const unavailable = toolsetUnavailable(input, "the Helm binary");
    unavailable.toolRefs = toolRefs;
    return unavailable;
  }
  res.command = [HelmBin, "lint", "--strict", "<chart>"];

  // A chart in the charts folder of another chart is the parent's business:
  // the parent's lint and render cover it.
  const charts = helmCharts(input.project).filter((c) => !c.subchart);
  // The rendering is shared with repository.kubernetes: charts render once
  // per Run, whichever Check asks first.
  const rendered = await renderHelmCharts(signal, input);
  if (rendered.err !== null) {
    return failedToRun(res, rendered.err);
  }
  const failed = rendered.failed;
  if (failed !== null) {
    res.tool = toolInfo(HelmRunner, failed.exitCode);
    res.status = StatusToolError;
    res.reasonCode = "tool_failed";
    res.reason = `helm exited with ${String(failed.exitCode)}: ${redactedOneLineTail(input.redactor, failed.stderr, 400)}`;
    return res;
  }
  let blocked = 0;
  let n = 0;
  let worst = rendered.worst;
  const outputs = new ToolOutputs(helmID, input.context.id);
  // lint starts one Helm container for `helm lint` and returns it, or
  // undefined once the Check is over.
  const lint = async (cmd: string[]): Promise<ContainerResult | undefined> => {
    const docker = input.docker;
    if (docker === null) {
      throw new Error("no Docker driver is configured");
    }
    n++;
    const spec = snapshotToolContainer(
      input,
      `helm-${String(n)}`,
      HelmRunner,
      cmd,
      "",
      helmEnv,
    );
    let c: ContainerResult;
    try {
      c = await docker.runContainer(signal, {
        ...spec,
        mounts: [
          ...(spec.mounts ?? []),
          { volume: input.toolsetVolume, path: MountPath, readOnly: true },
        ],
      });
    } catch (err) {
      failedToRun(res, err);
      return undefined;
    }
    worst = Math.max(worst, c.exitCode);
    res.tool = toolInfo(HelmRunner, worst);
    if (c.exitCode > 1) {
      res.status = StatusToolError;
      res.reasonCode = "tool_failed";
      res.reason = `helm exited with ${String(c.exitCode)}: ${redactedOneLineTail(input.redactor, goString(c.stderr), 400)}`;
      return undefined;
    }
    return c;
  };

  for (const chart of charts) {
    if (chart.missing.length > 0) {
      blocked++;
      limitations.push({
        reason_code: reasonDependenciesNotVendored,
        message: `the chart declares dependencies that are not vendored under charts/ (${shownDependencies(chart.missing)}), and Helm cannot download them without network access, so the chart was not linted or rendered`,
        check_id: helmID,
        path: chartFile(chart, "Chart.yaml"),
      });
      continue;
    }

    const c = await lint(helmLintCommand(chart.dir));
    if (c === undefined) {
      return res;
    }
    // `helm lint` says what it found in [INFO], [WARNING] and [ERROR]
    // messages. An exit code that says it failed, without one of them, is not
    // something to blame the chart for.
    const found = outputs.read(
      "helm",
      `helm-${String(n)}`,
      c,
      () => {
        const f = helmLintFindings(input, chart.dir, goString(c.stdout));
        if (c.exitCode !== 0 && f.length === 0) {
          throw new UnreadableOutput(
            "helm lint failed and printed none of its messages",
            "helm lint exits with an error but prints none of the messages it documents",
          );
        }
        return f;
      },
      shownPath(chart.dir),
    );
    if (found !== undefined) {
      appendAll(findings, found);
    }

    if (!chart.library && chart.otherValues > 0) {
      limitations.push(valuesNotRenderedLimitation(chart));
    }
    for (const values of ["", ...chart.values]) {
      const r = lookupRender(rendered, chart.dir, values);
      if (r === undefined) {
        continue;
      }
      // `helm template` says that a chart does not render with an exit code
      // and an "Error:" message. Without a message there is nothing to show.
      outputs.read(
        "helm",
        `helm-render-${String(rendered.renders.indexOf(r) + 1)}`,
        {
          stdout: r.stdout,
          stderr: Buffer.from(r.stderr),
          // Only the message of a failed render is read.
          stderrTruncated: r.exitCode !== 0 && r.stderrTruncated === true,
        },
        () => {
          if (r.exitCode === 0) {
            return;
          }
          if (trimSpace(r.stderr) === "") {
            throw new UnreadableOutput(
              "helm template failed without any message",
              "helm template exits with an error but prints no message",
            );
          }
          findings.push(helmRenderFailure(input, chart.dir, values, r.stderr));
        },
        shownPath(chart.dir),
        "stderr",
      );
    }
  }

  if (blocked === charts.length) {
    res.status = StatusBlocked;
    res.reasonCode = reasonDependenciesNotVendored;
    res.reason = `every chart (${String(blocked)}) has dependencies that are not vendored under charts/`;
  } else if (blocked > 0) {
    res.status = StatusPartial;
    res.reasonCode = reasonDependenciesNotVendored;
    res.reason = `${String(blocked)} of ${String(charts.length)} charts have dependencies that are not vendored under charts/`;
  } else {
    res.status = StatusCompleted;
  }
  outputs.apply(res);
  return res;
}

/**
 * valuesNotRenderedLimitation says how many values files of a chart no render
 * used, so that a chart that fails only with one of them is not read as a
 * chart that was checked with it.
 */
function valuesNotRenderedLimitation(chart: HelmChart): Limitation {
  const where = chart.dir === "." ? "the project root" : shownPath(chart.dir);
  return {
    reason_code: reasonValuesFilesNotRendered,
    message: `the chart in ${where} has ${String(chart.otherValues)} more values files that were not rendered (values*.yml files of the chart folder and values files in its ci folder): only the default values and the values*.yaml files of the chart folder were rendered`,
    check_id: helmID,
    path: chartFile(chart, "Chart.yaml"),
  };
}

// helmMessage starts a lint message: "[ERROR] templates/x.yaml: text". Go's
// `.` is every character but a newline; JavaScript's would also stop at a
// carriage return and the line separators.
const helmMessage = /^\[(INFO|WARNING|ERROR)\] ?([^\n]*)$/;

const lintLevels: Readonly<Record<string, string>> = {
  INFO: "info",
  WARNING: "warning",
  ERROR: "error",
};

/**
 * helmLintFindings reads the plain text of `helm lint`. Every INFO, WARNING
 * and ERROR message is a Finding, and none is a Gate. A lint error alone does
 * not say that the chart cannot be deployed; the render does.
 */
export function helmLintFindings(
  input: Input,
  d: string,
  output: string,
): Finding[] {
  const messages: { level: string; text: string }[] = [];
  for (let line of output.split("\n")) {
    line = trimRight(line, "\r");
    const m = helmMessage.exec(line);
    const last = messages.at(-1);
    if (m !== null) {
      messages.push({ level: m[1] ?? "", text: m[2] ?? "" });
    } else if (
      last !== undefined &&
      (line.startsWith("\t") || line.startsWith("  "))
    ) {
      last.text += "\n" + trimSpace(line);
    }
  }
  return messages.map((m) => {
    const at = m.text.indexOf(": ");
    let file = trimSpace(at < 0 ? m.text : m.text.slice(0, at));
    let text = at < 0 ? "" : m.text.slice(at + 2);
    if (file.includes(" ") || file.includes("\n") || at < 0) {
      // no file name in front of the text
      file = "";
      text = m.text;
    }
    const f = repoFinding(input, helmID, {
      tool: "helm",
      rule: "helm.lint",
      level: lintLevels[m.level] ?? "",
      path: chartFileOrChartYaml(input, d, file),
      line: 0,
      column: 0,
      message: trimSpace(text),
      raw: m.text,
    });
    return f;
  });
}

/**
 * helmRenderFailure is the error for a chart that does not render, with its
 * default values or with one values file.
 */
export function helmRenderFailure(
  input: Input,
  d: string,
  values: string,
  stderr: string,
): Finding {
  const text = trimSpace(stderr);
  let what = "default values";
  let at = chartFileOrChartYaml(input, d, "");
  let detail = "default";
  if (values !== "") {
    what = "values file " + shownPath(values);
    detail = values;
    at = chartFileOrChartYaml(input, d, values);
  }
  // The chart folder and the values file are the project's own names: they
  // reach the trusted message and title only when they look like paths.
  // Hardening beyond Go, which wrote them raw; the location keeps the path.
  const chart = d === "." ? "the project root" : shownPath(d);
  const rule = ruleHelmTemplate;
  const shown = text.startsWith("Error: ")
    ? text.slice("Error: ".length)
    : text;
  const f = repoFinding(input, helmID, {
    tool: "helm",
    rule,
    level: "error",
    path: at,
    line: 0,
    column: 0,
    message: `chart in ${chart} does not render with its ${what}: ${redactedTail(input.redactor, shown, 300)}`,
    raw: text,
  });
  // The same chart can fail with several values files; each is its own Finding.
  f.fingerprint = newFingerprint(helmID, rule, join(d, "Chart.yaml"), detail);
  f.title = redactedTitle(
    input.redactor,
    `Chart ${chart} does not render with ${what}`,
  );
  return f;
}

/**
 * chartFileOrChartYaml returns the project-relative path of a file that Helm
 * named relative to the chart folder, or the chart's Chart.yaml when the name
 * is empty, a folder or not a regular file of the Snapshot.
 */
export function chartFileOrChartYaml(
  input: Pick<Input, "snapshotDir">,
  d: string,
  name: string,
): string {
  const fallback = join(d, "Chart.yaml");
  name = clean(name.startsWith("/") ? name.slice(1) : name);
  if (name === "." || name.startsWith("..")) {
    return fallback;
  }
  const rel = join(d, name);
  if (regularSize(input.snapshotDir, rel) === undefined) {
    return fallback;
  }
  return rel;
}

/**
 * shownDependencies lists dependency names from a Chart.yaml for trusted
 * text, with a placeholder for a name that does not look like a name. Go used
 * it for repository.kubernetes only and wrote the names of repository.helm's
 * Limitation raw; the port uses it for both (hardening beyond Go).
 */
export function shownDependencies(names: readonly string[]): string {
  return names.map((n) => shownWord(n, "dependency name")).join(", ");
}
