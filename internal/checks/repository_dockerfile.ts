// repository.dockerfile runs hadolint on every Dockerfile outside
// node_modules and Test data (Go: repository_dockerfile.go). Error-level
// results are errors, never Gates.
import { readFileSync } from "node:fs";

import {
  Applicable,
  type Finding,
  type Limitation,
  NotApplicable,
  StatusCompleted,
} from "../resultset/types.ts";
import { Hadolint } from "../toolset/hadolint.ts";
import { type Check, register } from "./check.ts";
import type { Input, Result } from "./input.ts";
import { hadolintFindings } from "./repo_findings.ts";
import { dockerfileHeadBytes } from "./dockerfile_head.ts";
import {
  type DockerfileRefusal,
  dockerfileRefusals,
  dockerfileTargets,
} from "./repo_targets.ts";
import { cutList } from "./cut_text.ts";
import { shownPath } from "./shown_text.ts";
import { dockerfileNotRecognized } from "../resultset/reason_codes.ts";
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

export const dockerfileID = "repository.dockerfile";

// hadolintConfig is the pinned rule configuration, the file Go embeds.
const hadolintConfig = readFileSync(
  new URL("./config/hadolint.yaml", import.meta.url),
);

export const dockerfileCheck: Check = {
  applicability(p, c) {
    if (c.package !== null) {
      return [
        NotApplicable,
        "repository.dockerfile examines the whole project, not one package",
      ];
    }
    if (dockerfileTargets(p).length === 0) {
      return [
        NotApplicable,
        "the project has no Dockerfile outside node_modules and Test data",
      ];
    }
    return [Applicable, ""];
  },

  images(c) {
    return projectImages(c, Hadolint);
  },

  run: runDockerfile,
};

register(dockerfileID, dockerfileCheck);

/**
 * dockerfileLimitation names the files with a Dockerfile name that the tool
 * did not take for a Dockerfile because of the first-instruction rule's own
 * limits (a NUL byte, or no instruction in the first 64 KiB), each with its
 * cause, or returns nothing when there are none.
 */
export function dockerfileLimitation(
  checkID: string,
  refusals: readonly DockerfileRefusal[],
): Limitation[] {
  if (refusals.length === 0) {
    return [];
  }
  const named = cutList(
    refusals.map((r) => `${shownPath(r.path)} (${r.cause})`),
    20,
  ).join(", ");
  return [
    {
      reason_code: dockerfileNotRecognized,
      message: `${String(refusals.length)} file(s) with a Dockerfile name were not checked with hadolint, because the tool recognizes a Dockerfile by its first instruction within the first ${String(dockerfileHeadBytes >> 10)} KiB and a file with a NUL byte is binary: ${named}`,
      check_id: checkID,
      path: null,
    },
  ];
}

async function runDockerfile(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const findings: Finding[] = [];
  const res: Result = {
    status: StatusCompleted,
    toolRefs: [toolRef(Hadolint)],
    findings,
  };
  const base = [
    "/bin/hadolint",
    "--config",
    "/jspf/hadolint.yaml",
    "-f",
    "json",
  ];
  const paths = dockerfileTargets(input.project).map(snapshotPath);
  res.command = recordedCommand(base, paths);

  const outputs = new ToolOutputs(dockerfileID, input.context.id);
  const ok = await runChunks(
    signal,
    input,
    res,
    outputs,
    Hadolint,
    paths,
    (n, chunk) =>
      snapshotToolContainer(
        input,
        `hadolint-${String(n)}`,
        Hadolint,
        [...base, ...chunk],
        "",
        undefined,
        { path: "/jspf/hadolint.yaml", mode: 0o644, content: hadolintConfig },
      ),
    (_chunk, c) => {
      appendAll(findings, hadolintFindings(input, c.stdout));
    },
  );
  const refused = dockerfileLimitation(
    dockerfileID,
    dockerfileRefusals(input.project),
  );
  if (refused.length > 0) {
    res.limitations = [...(res.limitations ?? []), ...refused];
  }
  if (ok) {
    res.status = StatusCompleted;
    outputs.apply(res);
  }
  return res;
}
