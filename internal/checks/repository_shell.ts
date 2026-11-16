// repository.shell runs ShellCheck on shell scripts, once per dialect (Go:
// repository_shell.go). Error-level results are errors, never Gates. The
// project's own .shellcheckrc is not read, so the result does not depend on a
// configuration the project controls; inline directives keep working.
import { sortStrings } from "../gocompat/strings.ts";
import {
  Applicable,
  type Finding,
  NotApplicable,
  StatusCompleted,
  StatusPartial,
} from "../resultset/types.ts";
import { ShellCheck } from "../toolset/shellcheck.ts";
import { type Check, register } from "./check.ts";
import { cutFindings } from "./cut_findings.ts";
import type { Input, Result } from "./input.ts";
import { shellcheckFindings } from "./repo_findings.ts";
import { shellTargets } from "./repo_targets.ts";
import {
  projectImages,
  recordedCommand,
  runChunks,
  snapshotPath,
  snapshotToolContainer,
  toolRef,
} from "./repo_tools.ts";
import { ToolOutputs } from "./tool_output.ts";
import { appendAll } from "../gocompat/append.ts";

export const shellID = "repository.shell";

export const shellCheck: Check = {
  applicability(p, c) {
    if (c.package !== null) {
      return [
        NotApplicable,
        "repository.shell examines the whole project, not one package",
      ];
    }
    if (shellTargets(p).length === 0) {
      return [
        NotApplicable,
        "the project has no shell script outside node_modules and Test data",
      ];
    }
    return [Applicable, ""];
  },

  images(c) {
    return projectImages(c, ShellCheck);
  },

  run: runShell,
};

register(shellID, shellCheck);

async function runShell(signal: AbortSignal, input: Input): Promise<Result> {
  const findings: Finding[] = [];
  const res: Result = {
    status: StatusCompleted,
    toolRefs: [toolRef(ShellCheck)],
    findings,
  };

  const byDialect = new Map<string, string[]>();
  for (const s of shellTargets(input.project)) {
    const list = byDialect.get(s.dialect) ?? [];
    list.push(snapshotPath(s.path));
    byDialect.set(s.dialect, list);
  }
  const dialects = sortStrings([...byDialect.keys()]);

  const outputs = new ToolOutputs(shellID, input.context.id);
  for (const [i, dialect] of dialects.entries()) {
    const base = ["--norc", "-f", "json1", "-s", dialect];
    const paths = byDialect.get(dialect) ?? [];
    if (i === 0) {
      res.command = recordedCommand(["shellcheck", ...base], paths);
    }
    const ok = await runChunks(
      signal,
      input,
      res,
      outputs,
      ShellCheck,
      paths,
      (n, chunk) =>
        snapshotToolContainer(
          input,
          `shellcheck-${dialect}-${String(n)}`,
          ShellCheck,
          [...base, ...chunk],
          "",
          undefined,
        ),
      (_chunk, c) => {
        appendAll(findings, shellcheckFindings(input, c.stdout));
      },
    );
    if (!ok) {
      return res;
    }
  }
  res.status = StatusCompleted;
  const cut = cutFindings(findings, {
    checkID: shellID,
    what: "Findings of ShellCheck",
  });
  if (cut.limitation !== null) {
    res.findings = cut.kept;
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason =
      "some Findings are missing from this Check; see the Limitations";
    res.limitations = [cut.limitation];
  }
  outputs.apply(res);
  return res;
}
