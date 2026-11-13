// What the deployment files of a project say it starts (Go:
// modules_entrypoints_deploy.go). This finds the production entry points that
// the project's deployment files start: the jobs and services that a Helm
// chart, a Kubernetes manifest or a Dockerfile runs with `npm run <script>`,
// `npm start` or `node <file>`. Nothing is run and no chart is rendered.

import { numberedLogicalLines } from "../discovery/nodeversion.ts";
import { scriptSteps } from "../discovery/testchain.ts";
import type { Package, Project } from "../discovery/discovery.ts";
import { TestCode, TestData } from "../discovery/discovery.ts";
import { base, clean, ext, isAbs, join } from "../gocompat/path.ts";
import {
  sortStrings,
  toLower,
  toUpper,
  trimSpace,
} from "../gocompat/strings.ts";
import { type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import { goString } from "../gocompat/utf8.ts";
import * as yaml from "../yamlv3/yaml.ts";
import {
  yamlDocuments,
  visitKubernetesManifests,
} from "./kubernetes_manifests.ts";
import type { Input } from "./input.ts";
import { isYAMLString } from "./kubernetes_documents.ts";
import { manifestString, resolveLikeRequire } from "./modules_entrypoints.ts";
import {
  parseStartCommand,
  parseStartScript,
  type StartContext,
  type StartResult,
  type UnresolvedStart,
} from "./start_command.ts";
import { maxProjectFileBytes, readCapped } from "./readcap.ts";
import { candidates, dockerfileTargets } from "./repo_targets.ts";
import { chartFile, helmCharts, templatesPrefix } from "./repository_helm.ts";
import { appendAll } from "../gocompat/append.ts";

/** startedEntry is a production entry point that a deployment file starts. */
export interface StartedEntry {
  /** file is relative to the package. */
  file: string;
  /** deploymentFile is relative to the project. */
  deploymentFile: string;
  /** command is the command as the deployment file gives it. */
  command: string;
}

/** DeploymentCommand is one command that a deployment file starts. */
export interface DeploymentCommand {
  deploymentFile: string;
  argv: string[];
  /** workDir is the working directory the file names, or ""; it only makes an absolute `node` file relative. */
  workDir: string;
  /** package is the path of the package the command belongs to. */
  package: string;
  /** line is the line of the file the command is on, counted from 1. */
  line: number;
  /** text is the command as the file writes it: the words of the exec form, the text of the shell form. */
  text: string;
}

/** deploymentCommandsKey is the key under which the Checks of a Run share the project's deployment commands. */
const deploymentCommandsKey = "modules.cycles/deployment-commands";

/**
 * projectDeploymentCommands returns the deployment commands of the project,
 * computed once per Run and shared by the Executions of every package.
 */
export async function projectDeploymentCommands(
  signal: AbortSignal,
  input: Input,
): Promise<DeploymentCommand[]> {
  if (input.shared === null) {
    return deploymentCommands(input.project);
  }
  return input.shared.do<DeploymentCommand[]>(
    signal,
    deploymentCommandsKey,
    () => Promise.resolve([deploymentCommands(input.project), true]),
  );
}

/** StartCommands is what the start commands of a package start, and the ones that start nothing the parser could resolve. */
export interface StartCommands {
  /** started are the files a deployment file starts, in the order of the files and their commands, each file once. */
  started: StartedEntry[];
  /** unresolved are the commands that did not resolve, in the same order. */
  unresolved: UnresolvedStart[];
}

/**
 * deploymentEntryPoints returns the files of the package at pkgPath that the
 * project's deployment files start, in the order of the deployment files and
 * their commands, each file once, and the commands that did not resolve.
 * commands are the project's deployment commands (see deploymentCommands),
 * manifest is the package's package.json, whose scripts `npm run` follows.
 * Only files in covered count.
 */
export function deploymentEntryPoints(
  commands: readonly DeploymentCommand[],
  pkgPath: string,
  manifest: Uint8Array,
  covered: ReadonlySet<string>,
): StartCommands {
  const scripts = manifestScripts(manifest);
  const out: StartCommands = { started: [], unresolved: [] };
  const seen = new Set<string>();
  // A command that many mappings repeat is read once.
  const read = new Map<string, StartResult>();
  for (const c of commands) {
    if (c.package !== pkgPath) {
      continue;
    }
    const key = c.workDir + "\0" + c.argv.join("\0");
    let result = read.get(key);
    if (result === undefined) {
      result = parseStartCommand(c.argv, startContext(scripts, c, covered));
      read.set(key, result);
    }
    const text = c.text;
    for (const f of result.files) {
      if (!seen.has(f)) {
        seen.add(f);
        out.started.push({
          file: f,
          deploymentFile: c.deploymentFile,
          command: text,
        });
      }
    }
    if (result.unresolved) {
      out.unresolved.push({
        source: c.deploymentFile,
        line: c.line,
        command: text,
      });
    }
  }
  return out;
}

/**
 * startContext is what the parser needs for a command: the scripts of the
 * package and the resolution of a token to a covered file. An absolute file
 * inside the command's working directory is read relative to it.
 */
function startContext(
  scripts: ReadonlyMap<string, string>,
  c: DeploymentCommand,
  covered: ReadonlySet<string>,
): StartContext {
  return {
    scripts,
    resolve: (token) => {
      let file = token;
      if (isAbs(file) && c.workDir !== "") {
        const prefix = clean("/" + c.workDir) + "/";
        const cleaned = clean(file);
        file = cleaned.startsWith(prefix)
          ? cleaned.slice(prefix.length)
          : cleaned;
      }
      return resolveLikeRequire(file, covered);
    },
  };
}

/**
 * startScriptEntryPoints returns the covered files that the `start` script of
 * a package.json starts and, when the script starts something the parser could
 * not resolve, that command with the file and line of the script. manifestPath
 * is the project-relative path of the package.json.
 */
export function startScriptEntryPoints(
  manifest: Uint8Array,
  manifestPath: string,
  covered: ReadonlySet<string>,
): { files: string[]; unresolved: UnresolvedStart[] } {
  const scripts = manifestScripts(manifest);
  const text = scripts.get("start");
  if (text === undefined) {
    return { files: [], unresolved: [] };
  }
  const result = parseStartScript(
    text,
    {
      scripts,
      resolve: (token) => resolveLikeRequire(token, covered),
    },
    "start",
  );
  return {
    files: result.files,
    unresolved: result.unresolved
      ? [
          {
            source: manifestPath,
            line: startScriptLine(manifest),
            command: text,
          },
        ]
      : [],
  };
}

/** startScriptLine is the line of package.json on which the key `start` of `scripts` stands, or 1 when it is not found. */
function startScriptLine(manifest: Uint8Array): number {
  const text = Buffer.from(manifest).toString("utf8");
  const scripts = text.indexOf('"scripts"');
  if (scripts < 0) {
    return 1;
  }
  const m = /"start"\s*:/.exec(text.slice(scripts));
  if (m === null) {
    return 1;
  }
  return text.slice(0, scripts + m.index).split("\n").length;
}

const scriptsSchema: Schema = {
  kind: "struct",
  type: "struct { Scripts map[string]json.RawMessage }",
  fields: [
    {
      name: "scripts",
      schema: {
        kind: "map",
        type: "map[string]json.RawMessage",
        elem: { kind: "raw" },
      },
    },
  ],
};

/** manifestScripts returns the scripts of a package.json that are strings. */
export function manifestScripts(manifest: Uint8Array): Map<string, string> {
  const scripts = new Map<string, string>();
  let m: { scripts: Map<string, Uint8Array | null> | null };
  try {
    m = unmarshal(manifest, scriptsSchema) as typeof m;
  } catch {
    return scripts;
  }
  for (const [name, raw] of m.scripts ?? []) {
    const s = manifestString(raw);
    if (s !== undefined) {
      scripts.set(name, s);
    }
  }
  return scripts;
}

/**
 * packageContaining returns the package whose folder most closely contains a
 * project-relative file, or the root package when none does.
 */
export function packageContaining(
  file: string,
  packages: readonly Package[],
): string {
  let best = ".";
  for (const p of packages) {
    if (
      p.path !== "." &&
      file.startsWith(p.path + "/") &&
      (best === "." || p.path.length > best.length)
    ) {
      best = p.path;
    }
  }
  return best;
}

/**
 * deploymentCommands returns the commands of the project's deployment files,
 * in path order and then in the order of each file, each with the package it
 * belongs to. Only evident deployments of the service count: files in Test
 * code or Test data, Helm test hooks, and Dockerfiles and Helm values files
 * named for development, a local run, tests or CI are not read. Each file is
 * read and parsed once; the plain manifests come parsed from the discovery of
 * repository.kubernetes.
 */
export function deploymentCommands(p: Project): DeploymentCommand[] {
  const classOf = new Map(p.files.map((f) => [f.path, f.class]));
  const deploys = (f: string): boolean => {
    const c = classOf.get(f);
    return c !== TestCode && c !== TestData;
  };
  const read = (f: string): Uint8Array | undefined => {
    if (!deploys(f)) {
      return undefined;
    }
    try {
      return readCapped(p.root, f, maxProjectFileBytes);
    } catch {
      return undefined;
    }
  };
  const byFile = new Map<string, DeploymentCommand[]>();
  const addRootPackageCommands = (
    f: string,
    cmds: DeploymentCommand[],
  ): void => {
    for (const c of cmds) {
      c.package = ".";
    }
    byFile.set(f, cmds);
  };

  const charts = helmCharts(p);
  const chartFiles: string[] = [];
  for (const c of charts) {
    chartFiles.push(chartFile(c, "values.yaml"));
    for (const v of c.values) {
      if (!namedForDevelopment(v)) {
        chartFiles.push(chartFile(c, v));
      }
    }
  }
  for (const f of candidates(p)) {
    for (const c of charts) {
      const templates = templatesPrefix(c);
      const e = ext(f.path);
      if (
        f.path.startsWith(templates) &&
        !f.path.startsWith(templates + "tests/") &&
        (e === ".yaml" || e === ".yml")
      ) {
        chartFiles.push(f.path);
        break;
      }
    }
  }
  for (const f of chartFiles) {
    const data = read(f);
    if (data !== undefined) {
      addRootPackageCommands(f, yamlCommands(f, yamlDocuments(data)));
    }
  }
  visitKubernetesManifests(p, charts, (f, docs) => {
    if (!byFile.has(f) && deploys(f)) {
      addRootPackageCommands(f, yamlCommands(f, docs));
    }
  });
  for (const f of dockerfileTargets(p)) {
    if (namedForDevelopment(base(f))) {
      continue;
    }
    const data = read(f);
    if (data !== undefined) {
      const cmds = dockerfileCommands(f, data);
      for (const c of cmds) {
        c.package = packageContaining(f, p.packages);
      }
      byFile.set(f, cmds);
    }
  }

  const out: DeploymentCommand[] = [];
  for (const f of sortStrings([...byFile.keys()])) {
    appendAll(out, byFile.get(f) ?? []);
  }
  return out;
}

/** developmentTokens are the words in the name of a Dockerfile or Helm values file that say it is not for production. */
const developmentTokens = new Set(["dev", "local", "test", "ci"]);

/**
 * namedForDevelopment says whether a file name, split on `.`, `-` and `_`,
 * has a word that says it is for development, a local run, tests or CI, such
 * as `Dockerfile.dev`, `test.Dockerfile` or `values-local.yaml`.
 */
export function namedForDevelopment(name: string): boolean {
  return toLower(name)
    .split(/[.\-_]/)
    .some((w) => w !== "" && developmentTokens.has(w));
}

interface MappingFrame {
  node: yaml.Node;
  /** next is the index of the next key of the mapping. */
  next: number;
  command: string[] | null;
  args: string[] | null;
  workDir: string;
  found: boolean;
  valid: boolean;
  /** line is the line of the first `command` or `args` key. */
  line: number;
  /** plain is a `command` that is one string, as the file writes it. */
  plain: string | null;
}

type Frame = { list: yaml.Node[]; next: number } | MappingFrame;

function isMappingFrame(f: Frame): f is MappingFrame {
  return "node" in f;
}

/**
 * yamlCommands returns the commands of the documents of a YAML stream: every
 * mapping with a `command` that is a list of strings or one plain command,
 * and/or `args` that are a list of strings, joined command first, with the
 * mapping's `workingDir`. A resource that is a Helm test hook is skipped.
 * Aliases are not followed. The walk keeps its own stack, as a document may
 * nest as deep as the parser allows; a mapping's command comes after those
 * of the mappings inside it, as in a recursive walk.
 */
export function yamlCommands(
  by: string,
  docs: readonly yaml.Node[],
): DeploymentCommand[] {
  const out: DeploymentCommand[] = [];
  const stack: Frame[] = [];
  const enter = (n: yaml.Node): void => {
    switch (n.kind) {
      case yaml.DocumentNode:
      case yaml.SequenceNode:
        stack.push({ list: n.content, next: 0 });
        break;
      case yaml.MappingNode:
        if (helmTestHook(n)) {
          return;
        }
        stack.push({
          node: n,
          next: 0,
          command: null,
          args: null,
          workDir: "",
          found: false,
          valid: true,
          line: 0,
          plain: null,
        });
        break;
    }
  };
  for (const doc of docs) {
    enter(doc);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined) {
        break;
      }
      if (!isMappingFrame(top)) {
        const child = top.list[top.next++];
        if (child === undefined) {
          stack.pop();
        } else {
          enter(child);
        }
        continue;
      }
      const content = top.node.content;
      const key = content[top.next];
      const val = content[top.next + 1];
      if (key === undefined || val === undefined) {
        stack.pop();
        if (top.found && top.valid) {
          const argv = [...(top.command ?? []), ...(top.args ?? [])];
          out.push({
            deploymentFile: by,
            argv,
            workDir: top.workDir,
            package: "",
            line: top.line,
            text:
              top.plain !== null && top.args === null
                ? top.plain
                : argv.join(" "),
          });
        }
        continue;
      }
      top.next += 2;
      switch (key.value) {
        case "command":
          top.found = true;
          top.line = top.line === 0 ? key.line : top.line;
          top.command = stringList(val) ?? plainCommand(val);
          top.plain =
            top.command !== null && isYAMLString(val) ? val.value : null;
          top.valid = top.valid && top.command !== null;
          break;
        case "args":
          top.found = true;
          top.line = top.line === 0 ? key.line : top.line;
          top.args = stringList(val);
          top.valid = top.valid && top.args !== null;
          break;
        case "workingDir":
          if (isYAMLString(val)) {
            top.workDir = val.value;
          }
          break;
      }
      enter(val);
    }
  }
  return out;
}

/**
 * helmTestHook says whether a mapping is a resource whose `helm.sh/hook`
 * annotation names a test hook, which only `helm test` runs.
 */
function helmTestHook(n: yaml.Node): boolean {
  const annotations = mappingValue(mappingValue(n, "metadata"), "annotations");
  const hook = mappingValue(annotations, "helm.sh/hook");
  if (hook?.kind !== yaml.ScalarNode) {
    return false;
  }
  return hook.value.split(",").some((h) => {
    const t = trimSpace(h);
    return t === "test" || t === "test-success";
  });
}

/** mappingValue returns the value of a key of a mapping, or null. */
function mappingValue(n: yaml.Node | null, key: string): yaml.Node | null {
  if (n?.kind !== yaml.MappingNode) {
    return null;
  }
  for (let i = 0; i + 1 < n.content.length; i += 2) {
    if (n.content[i]?.value === key) {
      return n.content[i + 1] ?? null;
    }
  }
  return null;
}

/** stringList returns the items of a non-empty list of strings, or null. */
function stringList(n: yaml.Node): string[] | null {
  if (n.kind !== yaml.SequenceNode || n.content.length === 0) {
    return null;
  }
  const out: string[] = [];
  for (const c of n.content) {
    if (!isYAMLString(c)) {
      return null;
    }
    out.push(c.value);
  }
  return out;
}

/**
 * plainCommand returns the words of a string command: the words of one plain
 * command, or `sh -c <text>` for a string that needs a shell, which the parser
 * opens. It is null for any other node.
 */
function plainCommand(n: yaml.Node): string[] | null {
  if (!isYAMLString(n)) {
    return null;
  }
  return shellForm(n.value);
}

/**
 * dockerfileCommands returns the commands that the last build stage of a
 * Dockerfile, the image that runs, starts, with its last WORKDIR: the last
 * ENTRYPOINT followed by the last CMD when both are in exec form, as Docker
 * joins them, then each of them alone, since a base image's ENTRYPOINT may
 * run the CMD. A form that is not a JSON list of strings is the shell form,
 * which Docker runs as `sh -c`. A shell-form ENTRYPOINT makes Docker ignore
 * the CMD, so the CMD then counts for nothing.
 */
export function dockerfileCommands(
  by: string,
  data: Uint8Array,
): DeploymentCommand[] {
  let workDir = "";
  let cmd: Instruction | null = null;
  let entrypoint: Instruction | null = null;
  for (const { text, line: lineNo } of numberedLogicalLines(goString(data))) {
    const sp = text.indexOf(" ");
    const keyword = sp < 0 ? text : text.slice(0, sp);
    const rest = trimSpace(sp < 0 ? "" : text.slice(sp + 1));
    switch (toUpper(keyword)) {
      case "FROM":
        workDir = "";
        cmd = null;
        entrypoint = null;
        break;
      case "WORKDIR":
        workDir =
          isAbs(rest) || workDir === ""
            ? clean("/" + rest)
            : join(workDir, rest);
        break;
      case "CMD":
        cmd = dockerfileInstruction(rest, lineNo);
        break;
      case "ENTRYPOINT":
        entrypoint = dockerfileInstruction(rest, lineNo);
        break;
    }
  }
  if (entrypoint !== null && !entrypoint.exec) {
    cmd = null;
  }
  const out: DeploymentCommand[] = [];
  const add = (argv: string[], line: number, text: string): void => {
    if (argv.length > 0) {
      out.push({ deploymentFile: by, argv, workDir, package: "", line, text });
    }
  };
  if (
    entrypoint?.exec === true &&
    cmd?.exec === true &&
    entrypoint.argv.length > 0 &&
    cmd.argv.length > 0
  ) {
    const argv = [...entrypoint.argv, ...cmd.argv];
    add(argv, entrypoint.line, argv.join(" "));
  }
  for (const i of [entrypoint, cmd]) {
    if (i !== null) {
      add(i.argv, i.line, i.text);
    }
  }
  return out;
}

/** Instruction is a CMD or an ENTRYPOINT of a Dockerfile. */
interface Instruction {
  argv: string[];
  /** exec says that it is in exec form. */
  exec: boolean;
  line: number;
  /** text is the instruction as written: the words of the exec form, the text of the shell form. */
  text: string;
}

const stringArray: Schema = {
  kind: "slice",
  type: "[]string",
  elem: { kind: "string" },
};

/**
 * dockerfileInstruction reads the arguments of a CMD or an ENTRYPOINT: the
 * words of a JSON list of strings, or the shell form.
 */
function dockerfileInstruction(rest: string, line: number): Instruction {
  if (rest.startsWith("[")) {
    try {
      const list = unmarshal(Buffer.from(rest, "utf8"), stringArray) as {
        items(): string[];
      } | null;
      const argv = list === null ? [] : list.items();
      return { argv, exec: true, line, text: argv.join(" ") };
    } catch {
      // Not a JSON list of strings: the shell form.
    }
  }
  return { argv: shellForm(rest), exec: false, line, text: rest };
}

/**
 * shellForm returns the words that Docker runs for a shell-form command: the
 * words of one plain command, or `sh -c <text>`, which the parser opens. A
 * text without a word has none.
 */
function shellForm(text: string): string[] {
  const steps = scriptSteps(text);
  const only = steps?.[0];
  if (steps?.length === 1 && only !== undefined) {
    return only;
  }
  return trimSpace(text) === "" ? [] : ["sh", "-c", text];
}
