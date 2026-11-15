// The registry-data step that deps.deprecated, deps.outdated and (for its
// preconditions) sbom.generate share (Go: registry_fetch.go): one fetch per
// package with an npm lockfile (version 2 or 3, or the lockfile its install
// produced), however many of the Checks are selected. It runs the bundled
// Node script js/registry-data.js in a container of the package's Context
// image on Docker's default bridge network, as the
// Preparation phase allows, with the project's .npmrc and no host environment
// variables. The script resolves each package's registry the way npm does,
// asks at most 8 requests at a time and stops at the step's deadline.
//
// The data is never reused between Runs: every Run fetches its own, and the
// date of the fetch goes into the Report.
import { readFileSync } from "node:fs";

import type { Context, Project } from "../discovery/discovery.ts";
import type { Unsupported } from "../discovery/testcommand.ts";
import { deadline } from "../gocompat/context.ts";
import * as gojson from "../gocompat/json.ts";
import { join } from "../gocompat/path.ts";
import { sortStrings, toLower } from "../gocompat/strings.ts";
import {
  type Duration,
  millisecond,
  milliseconds,
  minute,
  second,
} from "../gocompat/time.ts";
import { decodeRune, RuneError } from "../gocompat/utf8.ts";
import { type Manifest, parseManifest } from "../lockfile/manifest.ts";
import { quote } from "../resultset/quote.ts";
import {
  type Applicability,
  Applicable,
  type Limitation,
  type Location,
  type Metric,
  NotApplicable,
  StatusBlocked,
  StatusCompleted,
  StatusInfrastructureError,
  StatusToolError,
  StatusUnsupported,
  type Tool,
} from "../resultset/types.ts";
import { newLimitation, newMetric } from "../resultset/zero.ts";
import type { Redactor } from "../redact/redact.ts";
import { redactedShorten } from "./cut_redacted.ts";
import { cutList } from "./cut_text.ts";
import { failedToRun, helperFailed } from "./helper_result.ts";
import type { Input, Result } from "./input.ts";
import { npmEnv, packageInstallID } from "./package_install.ts";
import { maxProjectFileBytes, readCapped } from "./readcap.ts";
import {
  type LockedVersion,
  lockedVersions,
  registryRequestPackages,
  type RegistryRequestPackage,
  rejectedDirectVersions,
  rejectedVersions,
} from "./registry_data.ts";
import {
  causeNoAnswer,
  causeNotTheLockedPackage,
  causeRegistryUrlInvalid,
  readRegistryAnswers,
  RegistryAnswers,
  type UnknownCause,
  unknownCauses,
} from "./registry_answers.ts";
import { lockedOrInstalledUnsupported } from "./lockfile_support.ts";
import { nodeUnsupported } from "./unsupported.ts";
import { dependencyLockfile } from "./security_dependencies.ts";
import {
  type RawCall,
  requireShape,
  shape,
  UnreadableOutput,
  unreadableResult,
  tooLargeResult,
  tooLargeSummary,
  tooLargeReasonCode,
  outputCut,
} from "./tool_output.ts";

const registryScriptPath = "/registry/registry-data.js";
const registryInputPath = "/registry/input.json";
/** registryConcurrency is the most requests that run at once. */
const registryConcurrency = 8;
/** registryRequestTimeout is how long one request may take. */
const registryRequestTimeout: Duration = 30n * second;
/**
 * registryStepTimeout is the time limit of the step; the engine applies the
 * same limit to the Checks that run it (see timeLimit in internal/engine).
 */
const registryStepTimeout: Duration = 5n * minute;
/**
 * registryDeadlineMargin is what the script leaves of the Check's time to
 * start the container and to hand its answer back.
 */
const registryDeadlineMargin: Duration = 15n * second;
/** maxUnknownNamed is how many names of unknown packages a message lists. */
const maxUnknownNamed = 20;

/** registryDataScript is js/registry-data.js, as it is in the repository. */
export const registryDataScript = readFileSync(
  new URL("js/registry-data.js", import.meta.url),
);

/**
 * registryDataApplicability is the Applicability of the Checks that read
 * registry data: they examine the lockfile of a package, or the one its
 * install produces.
 */
export function registryDataApplicability(
  id: string,
  c: Context,
): [Applicability, string] {
  if (c.package === null) {
    return [
      NotApplicable,
      id +
        " examines the registry data of a package's dependencies, and this is the project Context",
    ];
  }
  return [Applicable, ""];
}

/**
 * registryDataUnsupported is why the Checks that read registry data cannot
 * examine a package: a Node version the tool does not run, a lockfile it
 * cannot read, or without a lockfile an install it cannot do.
 */
export function registryDataUnsupported(
  p: Project,
  c: Context,
): Unsupported | null {
  return nodeUnsupported(p, c) ?? lockedOrInstalledUnsupported(p, c);
}

/**
 * registryDataPrerequisites asks for the install only when the package has
 * no lockfile, because then the lockfile its install produces is what is
 * read.
 */
export function registryDataPrerequisites(c: Context): string[] {
  const pkg = c.package;
  // No package, or one with a lockfile or without a possible install.
  if (pkg?.npmLockfile !== "" || pkg.installUnsupported != null) {
    return [];
  }
  return [packageInstallID];
}

/** registryDataImages is the Node image of the package, when the step can run. */
export function registryDataImages(c: Context): string[] {
  if (
    c.package === null ||
    c.node === null ||
    c.package.lockfileUnsupported !== null ||
    (c.package.npmLockfile === "" && c.package.installUnsupported != null)
  ) {
    return [];
  }
  return [c.node.image];
}

/**
 * metric is a Metric of a Check's Result; the engine fills the IDs.
 * (Go: resultset.Metric{Name, Value: floatPtr(n), Unit}.)
 */
export function metric(name: string, value: number, unit: string): Metric {
  return newMetric({ name, value, unit });
}

/**
 * RegistryData is what the step made of one package: the locked versions,
 * what the registry said about them, or why the data cannot be used.
 */
export class RegistryData {
  readonly redactor: Redactor;
  constructor(redactor: Redactor) {
    this.redactor = redactor;
  }
  versions: LockedVersion[] = [];
  asked: RegistryRequestPackage[] = [];
  answers: RegistryAnswers = new RegistryAnswers(null, []);
  /**
   * rejected are the registry entries of the lockfile with an invalid name
   * or version (see rejectedVersions). They are unknown, never fine.
   */
  rejected: string[] = [];
  /** rejectedDirect are those of them that the manifest names. */
  rejectedDirect: string[] = [];
  /** locate points a Finding at the lockfile entry of a locked version. */
  locate: (key: string) => Location = () => {
    throw new Error("the registry data has no lockfile");
  };
  /** lockfilePath is the path Limitations point at. */
  lockfilePath = "";
  command: string[] = [];
  tool: Tool | null = null;
  /**
   * fail is set when the dependent Checks cannot use the data. The Checks
   * return a copy of it (see failed).
   */
  fail: Result | null = null;
  /**
   * unreadable is set, together with fail, when the helper exited cleanly but
   * printed an answer that cannot be read: the fixed summary and the raw
   * output. Each dependent Check keeps the raw output as artifacts of its own
   * execution.
   */
  unreadable: { summary: string; raw: RawCall } | null = null;

  /**
   * failed is the Result of a dependent Check when the data is unusable.
   * checkID and contextID say whose execution it is, for the artifacts of an
   * answer that could not be read.
   */
  failed(checkID: string, contextID: string): Result {
    const res: Result = { ...(this.fail ?? { status: StatusToolError }) };
    if (this.unreadable === null) {
      return res;
    }
    return (
      tooLargeResult(
        res,
        checkID,
        contextID,
        "the registry-data helper",
        "registry",
        this.unreadable.raw,
      ) ??
      unreadableResult(
        res,
        checkID,
        contextID,
        "the registry-data helper",
        "registry",
        this.unreadable.raw,
        this.unreadable.summary,
      )
    );
  }

  /** result starts the Result of a dependent Check that has data to evaluate. */
  result(): Result {
    return {
      status: StatusCompleted,
      command: this.command,
      tool: this.tool,
      registryDataDate: this.answers.fetchedAt,
    };
  }

  /**
   * unknownNamed is the packages that are unknown, and a text that names up
   * to maxUnknownNamed of them. Unknown are the packages the registry did
   * not answer for and the lockfile entries whose name or version is no
   * valid one, which were never asked about.
   */
  unknownNamed(): [string[], string] {
    return unknownList(this.redactor, [
      ...this.answers.unknownNames(this.asked),
      ...this.rejected,
    ]);
  }

  /**
   * unknownMetric is the Metric registry_unknown: how many packages the
   * registry did not answer for, with their names. Those packages are never
   * read as current or as not deprecated.
   */
  unknownMetric(): Metric {
    const [names] = this.unknownNamed();
    return this.unknownMetricOf(names);
  }

  /**
   * unknownMetricOf is registry_unknown for the given packages, for a Check
   * that only cares about some of them.
   */
  unknownMetricOf(names: string[]): Metric {
    const [sorted, list] = unknownList(this.redactor, names);
    const m = metric("registry_unknown", sorted.length, "packages");
    if (sorted.length > 0) {
      m.reason = list;
    }
    return m;
  }

  /**
   * unknownLimitations are the Gaps entries for the unknown packages, one
   * per cause, or none.
   */
  unknownLimitations(checkID: string): Limitation[] {
    const groups = this.answers.unknownByCause(this.asked);
    // A lockfile entry with an invalid name or version was never asked about.
    groups.set(causeNoAnswer, [
      ...(groups.get(causeNoAnswer) ?? []),
      ...this.rejected,
    ]);
    return this.unknownLimitationsByCause(checkID, groups, unknownCause);
  }

  /**
   * unknownLimitationsByCause is unknownLimitationsOf for the packages of
   * each cause. noAnswer is the sentence of the cause "no_answer", which
   * the Checks word for themselves; the other causes have one sentence each
   * (causeSentences).
   */
  unknownLimitationsByCause(
    checkID: string,
    groups: ReadonlyMap<UnknownCause, string[]>,
    noAnswer: string,
  ): Limitation[] {
    return unknownCauses.flatMap((cause) =>
      this.unknownLimitationsOf(
        checkID,
        groups.get(cause) ?? [],
        cause === causeNoAnswer ? noAnswer : causeSentences[cause],
      ),
    );
  }

  /**
   * unknownLimitationsOf is the Gaps entry for the given packages, or none.
   * cause finishes the sentence "N packages of the lockfile ...".
   */
  unknownLimitationsOf(
    checkID: string,
    names: string[],
    cause: string,
  ): Limitation[] {
    const [sorted, list] = unknownList(this.redactor, names);
    if (sorted.length === 0) {
      return [];
    }
    const one = sorted.length === 1;
    return [
      newLimitation({
        reason_code: "registry_unknown_packages",
        check_id: checkID,
        path: this.lockfilePath,
        message: `${String(sorted.length)} ${one ? "package" : "packages"} of the lockfile ${cause}, so nothing is known about ${one ? "it" : "them"}: ${list}`,
      }),
    ];
  }
}

/**
 * causeSentences finishes "N packages of the lockfile ..." for the causes
 * that name the lockfile or the .npmrc and not a failed request. They are
 * fixed words: nothing of the registry's answer is in them.
 */
const causeSentences = {
  [causeNotTheLockedPackage]:
    "with no listing of the locked version and integrity hash at the registry that was asked",
  [causeRegistryUrlInvalid]:
    "with a registry setting in the project's .npmrc that is no http or https URL",
} as const;

/**
 * unknownCause is why the packages of the Gaps entry are unknown, as the
 * deprecations Check sees it.
 */
const unknownCause =
  "got no answer from the registry (HTTP 401, 403, 404, a timeout or another failure)";

/**
 * unknownList sorts names and makes the text that names up to
 * maxUnknownNamed of them. The names are text of the project: each goes
 * into the list as quoted text (resultset quote), cut to a sensible length.
 */
export function unknownList(
  redactor: Redactor,
  names: string[],
): [string[], string] {
  sortStrings(names);
  const quoted = names.map((n) => quote(redactedShorten(redactor, n, 100)));
  return [names, cutList(quoted, maxUnknownNamed).join(", ")];
}

/**
 * registryData fetches the registry data of the package of the Context,
 * once per Run however many Checks ask.
 */
export async function registryData(
  signal: AbortSignal,
  input: Input,
): Promise<RegistryData> {
  if (input.shared === null) {
    return fetchRegistryData(signal, input);
  }
  return input.shared.do(
    signal,
    "registry-data/" + input.context.id,
    async (s): Promise<[RegistryData, boolean]> => {
      // A fetch that was cut short by a cancelled or expired signal says
      // nothing for the next caller, which has its own.
      const d = await fetchRegistryData(s, input);
      return [d, !s.aborted];
    },
  );
}

async function fetchRegistryData(
  signal: AbortSignal,
  input: Input,
): Promise<RegistryData> {
  const d = new RegistryData(input.redactor);
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("the registry-data step needs a package Context");
  }
  const u = nodeUnsupported(input.project, input.context);
  if (u !== null) {
    d.fail = {
      status: StatusUnsupported,
      reasonCode: u.code,
      reason: u.reason,
    };
    return d;
  }
  const [src, unsupported] = dependencyLockfile(input);
  if (src === null) {
    d.fail = unsupported;
    return d;
  }
  d.lockfilePath = src.path;
  const located = src.located;
  d.locate =
    located !== null
      ? (key) => located.location(key)
      : () => input.location("primary", src.path, 0, 0);
  const manifest = manifestOfPackage(input);
  d.versions = lockedVersions(src.lock, manifest);
  d.asked = registryRequestPackages(d.versions);
  d.rejected = rejectedVersions(src.lock);
  d.rejectedDirect = rejectedDirectVersions(src.lock, manifest);
  d.command = ["node", registryScriptPath];
  if (d.asked.length === 0) {
    // Nothing is resolved from a registry, so there is nothing to ask.
    return d;
  }
  const node = input.context.node;
  const drv = input.docker;
  if (node === null || drv === null) {
    d.fail = {
      status: StatusInfrastructureError,
      reasonCode: "docker_setup_failed",
      reason: "the registry-data step has no Node image to run in",
    };
    return d;
  }

  const inputDoc = gojson.marshal(
    {
      npmrc: projectNPMRC(input),
      packages: d.asked,
      concurrency: registryConcurrency,
      request_timeout_ms: milliseconds(registryRequestTimeout),
      deadline_ms: milliseconds(registryDeadline(signal)),
    },
    scriptInputShape,
  );
  let c;
  try {
    c = await drv.runContainer(signal, {
      name: "registry-" + toLower(input.context.id),
      image: node.image,
      cmd: ["node", registryScriptPath, registryInputPath],
      env: npmEnv(),
      // The fetch runs on Docker's default bridge, with outbound access, as
      // the Preparation phase allows.
      preparation: true,
      files: [
        { path: registryScriptPath, mode: 0o644, content: registryDataScript },
        {
          path: registryInputPath,
          mode: 0o644,
          content: Buffer.from(inputDoc, "utf8"),
        },
      ],
    });
  } catch (err) {
    d.fail = failedToRun({ status: StatusCompleted }, err);
    return d;
  }
  d.tool = { name: "npm registry", version: null, exit_code: c.exitCode };
  if (c.exitCode !== 0 || c.oomKilled) {
    d.fail = helperFailed(
      { status: StatusCompleted },
      "registry-data",
      c,
      400,
      input.redactor,
    );
    return d;
  }
  if (outputCut(c)) {
    d.fail = {
      status: StatusToolError,
      reasonCode: tooLargeReasonCode,
      reason: `The output of the registry-data helper could not be read: ${tooLargeSummary}.`,
    };
    d.unreadable = { summary: tooLargeSummary, raw: c };
    return d;
  }
  // A helper that exits cleanly but prints something else than its answer
  // says nothing about the packages: a tool problem, with the raw output
  // kept, and never a registry that did not answer.
  try {
    requireShape("the registry-data helper", c.stdout, registryAnswersShape);
    d.answers = readRegistryAnswers(c.stdout);
  } catch (err) {
    const summary =
      err instanceof UnreadableOutput
        ? err.summary
        : "it is not the document the helper writes";
    d.fail = {
      status: StatusToolError,
      reasonCode: "tool_output_unreadable",
      reason: `The output of the registry-data helper could not be read: ${summary}.`,
    };
    d.unreadable = { summary, raw: c };
    return d;
  }
  const [code, reason] = d.answers.allFailed(d.asked);
  if (code !== "") {
    d.fail = {
      status: StatusBlocked,
      reasonCode: code,
      reason,
      command: d.command,
      tool: d.tool,
    };
  }
  return d;
}

/** registryAnswersShape is the document js/registry-data.js documents. */
const registryAnswersShape = shape.object({
  fetched_at: shape.string,
  packages: shape.nullable(
    shape.array(
      shape.object(
        { name: shape.string, status: shape.string },
        {
          registry: shape.string,
          http_status: shape.number,
          error: shape.string,
          latest: shape.string,
          latest_deprecated: shape.string,
          not_locked: shape.nullable(shape.array(shape.string)),
          versions: shape.nullable(
            shape.mapOf(
              shape.object(
                {},
                { deprecated: shape.string, published: shape.string },
              ),
            ),
          ),
        },
      ),
    ),
  ),
});

/** scriptInputShape is the JSON the fetch script reads, in Go's field order. */
const scriptInputShape = gojson.object([
  ["npmrc", gojson.string],
  [
    "packages",
    gojson.nullable(
      gojson.array(
        gojson.object([
          ["name", gojson.string],
          ["versions", gojson.nullable(gojson.array(gojson.string))],
          ["direct", gojson.bool],
          [
            "locked",
            gojson.nullable(
              gojson.array(
                gojson.object([
                  ["version", gojson.string],
                  ["integrity", gojson.string],
                  ["resolved_host", gojson.string],
                ]),
              ),
            ),
          ],
        ]),
      ),
    ),
  ],
  ["concurrency", gojson.number],
  ["request_timeout_ms", gojson.number],
  ["deadline_ms", gojson.number],
]);

/**
 * registryDeadline is how long the script may run: what is left of the
 * Check's time, less a margin, and never more than the step's limit.
 */
export function registryDeadline(signal: AbortSignal): Duration {
  let limit = registryStepTimeout - registryDeadlineMargin;
  const at = deadline(signal);
  if (at !== undefined) {
    const left =
      BigInt(Math.trunc(at - performance.now())) * millisecond -
      registryDeadlineMargin;
    if (left < limit) {
      limit = left;
    }
  }
  if (limit < 5n * second) {
    limit = 5n * second;
  }
  return limit;
}

/**
 * toValidUTF8 is Go's string(bytes.ToValidUTF8(data, nil)): the text with
 * every run of invalid bytes left out.
 */
function toValidUTF8(data: Uint8Array): string {
  const keep: number[] = [];
  for (let i = 0; i < data.length;) {
    const [r, size] = decodeRune(data, i);
    if (r === RuneError && size === 1) {
      i++;
      continue;
    }
    for (let j = i; j < i + size; j++) keep.push(data[j] ?? 0);
    i += size;
  }
  return Buffer.from(keep).toString("utf8");
}

/**
 * projectNPMRC is the text of the package's own .npmrc, which is where npm
 * looks for the project's registry settings when it installs in the
 * package's folder. A missing or unreadable file is no settings.
 */
export function projectNPMRC(input: Input): string {
  try {
    return toValidUTF8(
      readCapped(
        input.snapshotDir,
        join(input.context.package?.path ?? ".", ".npmrc"),
        1 << 20,
      ),
    );
  } catch {
    return "";
  }
}

/** manifestOfPackage reads the package's package.json, or returns null. */
export function manifestOfPackage(input: Input): Manifest | null {
  try {
    return parseManifest(
      readCapped(
        input.snapshotDir,
        join(input.context.package?.path ?? ".", "package.json"),
        maxProjectFileBytes,
      ),
    );
  } catch {
    return null;
  }
}
