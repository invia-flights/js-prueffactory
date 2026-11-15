// schema.drift runs the generator scripts of a package, in a separate copy of
// the package's installed Working copy and on the Run's internal network,
// and reports the committed files whose content the generators change (Go:
// schema_drift.go).
//
// A generator script is a script of the package.json whose name points to
// generation and whose command is a plain `node <file>` call (see
// discovery's generatorScripts). Nothing else of the project's scripts runs,
// and no shell does.
import { readFileSync } from "node:fs";

import type { ContainerResult, ContainerSpec, File } from "../docker/driver.ts";
import { NetworkNone } from "../docker/driver.ts";
import type { GeneratorScript } from "../discovery/generators.ts";
import { isDeadline, withTimeout } from "../gocompat/context.ts";
import { toLower } from "../gocompat/strings.ts";
import { millisecond } from "../gocompat/time.ts";
import { type GoSlice, type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import {
  Applicable,
  NotApplicable,
  StatusUnsupported,
} from "../resultset/types.ts";
import { type Check, register } from "./check.ts";
import { installUnsupported } from "./unsupported.ts";
import { failedToRun, helperFailed } from "./helper_result.ts";
import type { Input, Result } from "./input.ts";
import { Turns } from "./turns.ts";
import {
  nodeImages,
  packageInstallID,
  workMount,
  workPath,
} from "./package_install.ts";
import {
  type DriftCompareOutput,
  type DriftFailure,
  type DriftFile,
  driftResult,
  schemaDriftID,
} from "./schema_drift_results.ts";
import {
  requireShape,
  shape,
  UnreadableOutput,
  unreadableResult,
  tooLargeResult,
} from "./tool_output.ts";

export { schemaDriftID } from "./schema_drift_results.ts";

export const schemaDrift: Check = {
  applicability(_p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "schema.drift examines packages, and this is the project Context",
      ];
    }
    if (c.package.generatorScripts.length === 0) {
      return [
        NotApplicable,
        "no_generator_script: the package has no generator script (see Generator scripts in the README)",
      ];
    }
    return [Applicable, ""];
  },

  unsupported: installUnsupported,

  /** prerequisites asks for the install: the generators run on its result. */
  prerequisites() {
    return [packageInstallID];
  },

  usesWorkingCopy() {
    return true;
  },

  images(c) {
    if (c.package === null || c.package.generatorScripts.length === 0) {
      return [];
    }
    return nodeImages(c);
  },

  run: runSchemaDrift,
};

register(schemaDriftID, schemaDrift);

/**
 * DriftDocker holds the Docker calls of the run, so that tests can stand in
 * for the containers.
 */
export interface DriftDocker {
  createVolume(
    signal: AbortSignal,
    input: Input,
    suffix: string,
  ): Promise<string>;
  runContainer(
    signal: AbortSignal,
    input: Input,
    spec: ContainerSpec,
  ): Promise<ContainerResult>;
}

function driverOf(input: Input) {
  if (input.docker === null) {
    // Go dereferenced the nil driver here and panicked.
    throw new Error("no Docker driver is configured");
  }
  return input.docker;
}

const realDriftDocker: DriftDocker = {
  createVolume: (signal, input, suffix) =>
    driverOf(input).createVolume(signal, suffix),
  runContainer: (signal, input, spec) =>
    driverOf(input).runContainer(signal, spec),
};

let driftDocker: DriftDocker = realDriftDocker;

/** useDriftDocker replaces the Docker calls of the run and returns the restore function. */
export function useDriftDocker(d: DriftDocker): () => void {
  driftDocker = d;
  return () => {
    driftDocker = realDriftDocker;
  };
}

const schemaDriftHelper = readFileSync(
  new URL("js/schema-drift.js", import.meta.url),
);

/**
 * driftCopyMount is where the generators' own copy of the Working copy is
 * mounted. It is the same place as the Working copy's, so that paths in a
 * generator's output read like the ones of the install.
 */
const driftCopyMount = workMount;
const driftHelper = "/jspf/schema-drift.js";

const str: Schema = { kind: "string" };
const driftFileType = "checks.driftFile";
const driftFileSchema: Schema = {
  kind: "slice",
  type: "[]" + driftFileType,
  elem: {
    kind: "struct",
    type: driftFileType,
    fields: [
      { name: "path", schema: str },
      { name: "size", schema: { kind: "int" } },
      { name: "content", schema: str },
      { name: "too_large", schema: { kind: "bool" } },
    ],
  },
};
const compareSchema: Schema = {
  kind: "struct",
  type: "checks.driftCompareOutput",
  fields: [
    { name: "changed", schema: driftFileSchema },
    { name: "created", schema: driftFileSchema },
    {
      name: "limits",
      schema: {
        kind: "struct",
        type: "checks.driftLimits",
        fields: [
          { name: "max_file", schema: { kind: "int" } },
          { name: "max_total", schema: { kind: "int" } },
        ],
      },
    },
  ],
};

/** manifestShape is what the helper's manifest step documents: a hash for each file. */
const manifestShape = shape.object({ files: shape.mapOf(shape.string) });

const driftFileShape = shape.object(
  { path: shape.string },
  { size: shape.number, content: shape.string, too_large: shape.boolean },
);

/** compareShape is what the helper's compare step documents. */
const compareShape = shape.object({
  changed: shape.nullable(shape.array(driftFileShape)),
  created: shape.nullable(shape.array(driftFileShape)),
  // The two limits the helper applied: the Check words its Limitation with them.
  limits: shape.object({ max_file: shape.number, max_total: shape.number }),
});

/**
 * parseCompare decodes the compare helper's answer; it throws
 * UnreadableOutput for anything else.
 */
function parseCompare(stdout: Uint8Array): DriftCompareOutput {
  requireShape("the schema-drift helper", stdout, compareShape);
  const out = unmarshal(stdout, compareSchema) as {
    changed: GoSlice | null;
    created: GoSlice | null;
    limits: { max_file: bigint; max_total: bigint };
  };
  return {
    changed: (out.changed?.items() ?? []) as DriftFile[],
    created: (out.created?.items() ?? []) as DriftFile[],
    limits: { maxFile: out.limits.max_file, maxTotal: out.limits.max_total },
  };
}

/**
 * runSchemaDrift copies the package's installed Working copy, runs the
 * generator scripts in the copy on the Run's internal network, and compares
 * what they left with the Snapshot. The generators are project code, so they
 * get what every container of the Execution phase gets and nothing more: no
 * network beyond the Run's own, the container limits of every container,
 * and a volume that belongs to this Check only. Each generator has the limit
 * generatorMs; one that is still running is stopped and named in the
 * Limitation generator_not_finished, the Check ends partial and the other
 * generators are still compared. The Check's time limit bounds all of them
 * together, and what outlives it ends the execution as timed out.
 */
async function runSchemaDrift(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("schema.drift runs in a package Context");
  }
  const u = installUnsupported(input.project, input.context);
  if (u !== null) {
    return { status: StatusUnsupported, reasonCode: u.code, reason: u.reason };
  }
  const scripts = pkg.generatorScripts;
  const first = scripts[0];
  if (first === undefined || input.context.node === null) {
    throw new Error("schema.drift runs in a package with generator scripts");
  }
  const res: Result = {
    status: StatusUnsupported,
    command: ["node", first.file, ...first.args],
  };
  const image = input.context.node.image;
  const suffix = toLower(input.context.id);
  const helper: File = {
    path: driftHelper,
    mode: 0o644,
    content: schemaDriftHelper,
  };

  let copyVolume: string;
  try {
    copyVolume = await driftDocker.createVolume(
      signal,
      input,
      "drift-" + suffix,
    );
  } catch (err) {
    return failedToRun(res, err);
  }

  const run = async (
    spec: ContainerSpec,
    within: AbortSignal = signal,
  ): Promise<ContainerResult> => driftDocker.runContainer(within, input, spec);

  let c: ContainerResult;
  try {
    // The copy: everything of the Working copy, installed dependencies included.
    c = await run({
      name: "driftcopy-" + suffix,
      image,
      network: NetworkNone,
      cmd: ["cp", "-a", "/shared/.", driftCopyMount + "/"],
      mounts: [
        { volume: input.workVolume, path: "/shared", readOnly: true },
        { volume: copyVolume, path: driftCopyMount },
      ],
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  if (c.exitCode !== 0) {
    return helperFailed(res, "working copy", c, 400, input.redactor);
  }

  // What the copy holds before the generators run, so that a file the
  // install or another Check changed is not taken for the generators' work.
  let before: ContainerResult;
  try {
    before = await run({
      name: "driftbefore-" + suffix,
      image,
      network: NetworkNone,
      cmd: ["node", driftHelper, "manifest", driftCopyMount],
      files: [helper],
      mounts: [{ volume: copyVolume, path: driftCopyMount, readOnly: true }],
      workDir: "/",
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  if (before.exitCode !== 0) {
    return helperFailed(res, "schema drift", before, 400, input.redactor);
  }
  const manifestCut = tooLargeResult(
    res,
    schemaDriftID,
    input.context.id,
    "the schema-drift helper",
    "manifest",
    before,
  );
  if (manifestCut !== undefined) {
    return manifestCut;
  }
  // A manifest that is not the helper's document would make every file look
  // as if the generators had created or changed it: a tool problem, with the
  // raw output kept, before any generator runs.
  try {
    requireShape("the schema-drift helper", before.stdout, manifestShape);
  } catch (err) {
    return unreadableResult(
      res,
      schemaDriftID,
      input.context.id,
      "the schema-drift helper",
      "manifest",
      before,
      err instanceof UnreadableOutput
        ? err.summary
        : "it is not the document the helper writes",
    );
  }

  const failures: DriftFailure[] = [];
  const unfinished: GeneratorScript[] = [];
  for (const [i, s] of scripts.entries()) {
    let g: ContainerResult;
    // Each generator has its own time inside the Check's: one that does not
    // end is stopped and named, and the others still run and are compared.
    const own = withTimeout(
      signal,
      BigInt(input.limits.generatorMs) * millisecond,
    );
    try {
      g = await run(
        {
          name: `drift-${suffix}-${String(i + 1)}`,
          image,
          cmd: ["node", s.file, ...s.args],
          ...(s.env.size > 0 ? { env: Object.fromEntries(s.env) } : {}),
          workDir: workPath(pkg),
          // The Run's internal network, like every container of the Execution
          // phase: a generator that needs the internet fails and is
          // reported, and never reaches it.
          network: input.network,
          mounts: [{ volume: copyVolume, path: driftCopyMount }],
        },
        own.signal,
      );
    } catch (err) {
      // The driver removes the container before it throws, so the copy is not
      // written to any longer when the comparison starts.
      if (!signal.aborted && isDeadline(own.signal)) {
        unfinished.push(s);
        continue;
      }
      return failedToRun(res, err);
    } finally {
      own.cancel();
    }
    if (g.exitCode !== 0 || g.oomKilled) {
      failures.push({
        script: s,
        exitCode: g.exitCode,
        oom: g.oomKilled,
        output: Buffer.concat([g.stdout, g.stderr]),
      });
    }
  }

  let after: ContainerResult;
  try {
    after = await run({
      name: "driftcompare-" + suffix,
      image,
      network: NetworkNone,
      cmd: [
        "node",
        driftHelper,
        "compare",
        driftCopyMount,
        "/snapshot",
        "/jspf/before.json",
      ],
      files: [
        helper,
        { path: "/jspf/before.json", mode: 0o644, content: before.stdout },
      ],
      mounts: [
        { volume: copyVolume, path: driftCopyMount, readOnly: true },
        { volume: input.snapshotVolume, path: "/snapshot", readOnly: true },
      ],
      workDir: "/",
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  if (after.exitCode !== 0) {
    return helperFailed(res, "schema drift", after, 400, input.redactor);
  }
  const compareCut = tooLargeResult(
    res,
    schemaDriftID,
    input.context.id,
    "the schema-drift helper",
    "compare",
    after,
  );
  if (compareCut !== undefined) {
    return compareCut;
  }
  let out: DriftCompareOutput;
  try {
    out = parseCompare(after.stdout);
  } catch (err) {
    return unreadableResult(
      res,
      schemaDriftID,
      input.context.id,
      "the schema-drift helper",
      "compare",
      after,
      err instanceof UnreadableOutput
        ? err.summary
        : "it is not the document the helper writes",
    );
  }

  const done = await driftResult(
    new Turns(signal),
    input,
    scripts,
    failures,
    out,
    unfinished,
  );
  if (res.command) done.command = res.command;
  return done;
}
