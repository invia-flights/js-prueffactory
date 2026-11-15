// The engine's side of redaction (Go: redaction.go): which values the Run
// registers and from where, the secret scan as a prerequisite of redaction,
// and what the Report says about it.
import { SecretsCheckID } from "../checks/security_secrets.ts";
import { shownEnvName } from "../checks/shown_text.ts";
import { Turns } from "../checks/turns.ts";
import type { Project } from "../discovery/discovery.ts";
import { proxySource } from "../docker/driver.ts";
import { turnOfTheEventLoop } from "../pace/pace.ts";
import { MaxEnvNames, MaxTextOnlyValues } from "../redact/envregistry.ts";
import { MaxEnvFiles, snapshotEnvFiles } from "../redact/envfiles.ts";
import { sortStrings } from "../gocompat/strings.ts";
import {
  EnvRule,
  MinLength,
  MaxNpmrcBytes,
  snapshotNpmrcFiles,
  WholeWordBelow,
} from "../redact/redact.ts";
import {
  type ExecStatus,
  type Limitation,
  type Redaction,
  type Set as ResultSet,
  StatusCompleted,
} from "../resultset/types.ts";
import type { InvalidReportError } from "../writer/writer.ts";
import type { RunState } from "./engine.ts";
import { deselectedResult, type ExecResult } from "./execution.ts";
import { ErrInterruptedBeforeTheRun } from "./source.ts";

// The names under which values are registered with the Redactor, for the
// diagnostics of a Report that fails validation.
const gitleaksSource = "gitleaks (security.secrets)";
const npmrcSource = ".npmrc";

/** SecretScan is what the Run knows about the secret scan once the Execution phase is over. */
export interface SecretScan {
  seen: boolean;
  status: ExecStatus;
  reason: string;
  /** unread is how many values the scan flagged and the tool could not read. */
  unread: number;
}

/**
 * registerSecretScan records how the secret scan went and hands the values it
 * found to the Redactor. The engine calls it the moment the scan ended, before
 * any other Check starts, so that a Check which redacts before it cuts knows
 * every value. It does nothing for another Check and when it ran before.
 */
export function registerSecretScan(r: RunState, res: ExecResult): void {
  if (res.p.entry.id !== SecretsCheckID || r.scan.seen) {
    return;
  }
  r.scan = {
    seen: true,
    status: res.exec.status,
    reason: res.exec.reason ?? "",
    unread: res.unreadValues,
  };
  r.redactor.addAllFrom(gitleaksSource, res.redact);
}

/**
 * takeSecretScan finishes the scan's result once the Execution phase is over.
 * The scan runs whether or not security.secrets is selected, because
 * redaction depends on the values it finds. When the Check is deselected it
 * is only a prerequisite: its Findings, Metrics and Limitations are dropped
 * and the Report shows it as deselected, as for any Check left out.
 */
export function takeSecretScan(r: RunState, res: ExecResult): ExecResult {
  if (res.p.entry.id !== SecretsCheckID) {
    return res;
  }
  registerSecretScan(r, res);
  if (!res.p.prerequisite) {
    return res;
  }
  r.prerequisites.push(res.p.entry.id);
  r.log.print(
    `${res.p.entry.id} is deselected and ran as a prerequisite of redaction: ${res.exec.status}`,
  );
  const stub = deselectedResult(res.p);
  stub.contextTools = res.contextTools;
  return stub;
}

/**
 * registerDockerEnvironment hands the Redactor the values of the proxy
 * variables that the docker CLI runs with, and the userinfo of a URL among
 * them: the CLI prints them in its error messages, and a Check puts such a
 * message in a reason. The Run calls it before the first Check.
 */
export function registerDockerEnvironment(r: RunState): void {
  r.redactor.addAllFrom(proxySource, r.cfg.docker?.secretValues() ?? []);
}

/**
 * collectNpmrcSecrets adds the tokens and passwords of the project's .npmrc
 * files to what is redacted. It reads the host-side Snapshot copy, so it has
 * to run before cleanup removes it.
 */
export function collectNpmrcSecrets(r: RunState): void {
  if (r.snap !== null) {
    const found = snapshotNpmrcFiles(r.snap.dir);
    r.redactor.addAllFrom(npmrcSource, found.values);
    r.npmrcNotFullyRead = found.cut;
  }
}

/** npmrcNotFullyReadLimitation tells the reader how many .npmrc files the tool read only in part, or null when it read all. */
export function npmrcNotFullyReadLimitation(count: number): Limitation | null {
  if (count === 0) {
    return null;
  }
  const files =
    count === 1
      ? "1 .npmrc file is larger than 16 MiB; only its first 16 MiB were"
      : `${String(count)} .npmrc files are larger than 16 MiB; only the first 16 MiB of each were`;
  return {
    reason_code: "npmrc_not_fully_read",
    message: `${files} read for secret values, so a secret after that point may be readable in the Report. The tool reads at most ${String(MaxNpmrcBytes >> 20)} MiB of an .npmrc file.`,
    check_id: null,
    path: null,
  };
}

/**
 * collectServiceSecrets adds the values of the project's .env file and of the
 * `environment` of every compose service, started by the Run or not, that look
 * like secrets (EnvRule) to what is redacted. A Service's log can echo them
 * into a reason in the Report. They are redacted in texts only: the values
 * are not necessarily secrets, so they are never replaced inside a path, a
 * Check or rule ID, a Service name or an image reference. The names of the
 * variables whose values stay readable are kept for the Report's Limitation.
 */
export function collectServiceSecrets(r: RunState, proj: Project): void {
  r.env.take(".env", proj.dotEnv);
  for (const s of proj.serviceEnvironments) {
    r.env.take(`Service ${s.service} environment`, s.env);
  }
}

/**
 * collectEnvFileSecrets adds the secret-looking values of every other env
 * file of the Snapshot (`.env.production`, `packages/api/.env`, `deploy.env`
 * and the like, outside node_modules and .git) to what is redacted, by the
 * same rule. It reads the host-side Snapshot copy, so it has to run before
 * cleanup removes it. The files it does not read, because of the cap on
 * their number or their size, are counted for the Report's Limitation.
 */
export async function collectEnvFileSecrets(
  r: RunState,
  signal: AbortSignal,
): Promise<void> {
  if (r.snap === null) {
    return;
  }
  try {
    const found = await snapshotEnvFiles(r.snap.dir, new Turns(signal));
    for (const f of found.files) {
      r.env.take(f.path, f.env);
    }
    r.envFilesNotRead = found.notRead;
  } catch (err) {
    if (signal.aborted) {
      throw ErrInterruptedBeforeTheRun;
    }
    throw err;
  }
}

/** envFilesNotReadLimitation tells the reader how many env files the tool did not read, or null when it read all. */
export function envFilesNotReadLimitation(count: number): Limitation | null {
  if (count === 0) {
    return null;
  }
  const files =
    count === 1 ? "1 env file was" : `${String(count)} env files were`;
  return {
    reason_code: "env_files_not_read",
    message: `${files} not read, so secret-looking values in ${count === 1 ? "it" : "them"} may be readable in the Report. The tool reads at most ${String(MaxEnvFiles)} env files of at most 1 MiB each (a file named .env, .env.<name> or <name>.env, at any depth outside node_modules and .git) and skips one it cannot open.`,
    check_id: null,
    path: null,
  };
}

/**
 * valuesNotRedactedLimitation tells the reader how many values the secret
 * scan flagged that the tool could not read, so that it did not redact them,
 * or returns null when there are none. When security.secrets was not selected
 * the scan ran only as a prerequisite and the Report holds none of its
 * Findings, so the message does not send the reader to them.
 */
export function valuesNotRedactedLimitation(
  unread: number,
  deselected = false,
): Limitation | null {
  if (unread === 0) {
    return null;
  }
  const values =
    unread === 1
      ? "1 value that the secret scan flagged"
      : `${String(unread)} values that the secret scan flagged`;
  const where = deselected
    ? "security.secrets was not selected, so the Report holds none of its Findings"
    : "The Findings of security.secrets say which matches these are";
  return {
    reason_code: "secret_values_not_redacted",
    message: `${values} could not be read, so ${unread === 1 ? "it is" : "they are"} not redacted. Check the Report for ${unread === 1 ? "it" : "them"} before you share it. ${where}${deselected ? ";" : ", and"} report_completeness.redaction.unread_values holds the count.`,
    check_id: null,
    path: null,
  };
}

/** maxNamedEnv is how many variable names the Limitation lists. */
const maxNamedEnv = 10;

/** shownNames shows variable names the way a trusted text may, sorted and without duplicates. */
function shownNames(names: readonly string[]): string[] {
  return sortStrings([...new Set(names.map((n) => shownEnvName(n)))]);
}

/** listNames is the first maxNamedEnv names, comma separated, and how many more there are. */
function listNames(names: readonly string[]): string {
  const more =
    names.length > maxNamedEnv
      ? ` and ${String(names.length - maxNamedEnv)} more`
      : "";
  return names.slice(0, maxNamedEnv).join(", ") + more;
}

/** EnvLeft is what the registry says about the variables whose values it left readable or replaced in part. */
export interface EnvLeft {
  /** left are the names of the variables whose values stay readable, sorted. */
  left: readonly string[];
  /** capped is the number of values beyond the cap on text-only values. */
  capped?: number;
  /** wholeWord are the names of the variables whose short value is replaced as a whole word only. */
  wholeWord?: readonly string[];
  /** unlisted is the number of names the registry did not keep. */
  unlisted?: number;
}

/**
 * envRuleLimitation tells the reader which rule decided what was redacted of
 * the project's environment values, when it left some readable. It returns
 * null when it left none. The message names ten variables; the full list is
 * report_completeness.redaction.env_names_left_readable.
 */
export function envRuleLimitation(
  left: readonly string[] | EnvLeft,
  capped = 0,
): Limitation | null {
  const info: EnvLeft = Array.isArray(left)
    ? { left: left as readonly string[], capped }
    : (left as EnvLeft);
  const names = shownNames(info.left);
  const wholeWord = shownNames(info.wholeWord ?? []);
  const cappedValues = info.capped ?? 0;
  if (names.length === 0 && cappedValues === 0) {
    return null;
  }
  const cap =
    cappedValues === 0
      ? ""
      : ` ${String(cappedValues)} secret-looking value${cappedValues === 1 ? " was" : "s were"} left readable because the tool redacts at most ${String(MaxTextOnlyValues)} values of env files and Service environments.`;
  const word =
    wholeWord.length === 0
      ? ""
      : ` A value of fewer than ${String(WholeWordBelow)} bytes made of letters alone is replaced only as a whole word, so that ordinary words stay intact, and stays readable inside a longer word; this concerns the variables ${listNames(wholeWord)}.`;
  const unlisted =
    (info.unlisted ?? 0) === 0
      ? ""
      : ` The tool keeps at most ${String(MaxEnvNames)} variable names of each kind; ${String(info.unlisted)} more were not kept and are not listed.`;
  return {
    reason_code: "env_values_left_readable",
    message: `${EnvRule} Values of these variables were left readable: ${listNames(names)}.${cap}${word}${unlisted} Secrets found by the secret scan and in .npmrc files are always redacted.`,
    check_id: null,
    path: null,
  };
}

/**
 * shortSecretsLimitation tells the reader how many values that the secret
 * scan, an .npmrc file or a URL named as secrets were too short to redact
 * (under MinLength bytes) and so stay readable, with the count per source and
 * never a value. It returns null when there were none.
 */
export function shortSecretsLimitation(
  sources: readonly { source: string; count: number }[],
): Limitation | null {
  const total = sources.reduce((n, s) => n + s.count, 0);
  if (total === 0) {
    return null;
  }
  const lead =
    total === 1
      ? "1 value named as a secret is"
      : `${String(total)} values named as secrets are`;
  const were = total === 1 ? "was" : "were";
  const per = sources.map((s) => `${s.source}: ${String(s.count)}`).join(", ");
  return {
    reason_code: "short_secrets_left_readable",
    message: `${lead} shorter than ${String(MinLength)} bytes and ${were} left readable, because replacing them would garble the Report. Count per source: ${per}.`,
    check_id: null,
    path: null,
  };
}

/**
 * ErrInterruptedDuringRedaction is thrown when an interrupt ended redaction:
 * nothing of the Report was written, so no half-redacted artifact is in the
 * report folder.
 */
export const ErrInterruptedDuringRedaction = new Error(
  "interrupted while redacting, no Report was written",
);

/**
 * redactSet removes every known secret from the result set and its artifacts
 * and records what happened in report_completeness. It runs before finalize,
 * so digests, sizes and the capped evidence all come from redacted text.
 *
 * It gives the event loop a turn after every artifact, so that an interrupt
 * gets through, and throws ErrInterruptedDuringRedaction when one ends it:
 * the caller writes nothing then. The first interrupt that came before the
 * step began does not end it, because the Report of a cancelled Run is still
 * written and must be redacted; the second interrupt (the hard stop) does.
 */
export async function redactSet(
  r: RunState,
  s: ResultSet,
  signal: AbortSignal,
): Promise<void> {
  const cancelledBefore = signal.aborted;
  const stopped = (): boolean =>
    r.aborted ||
    r.cfg.hardStop?.aborted === true ||
    (!cancelledBefore && signal.aborted);
  const artifacts = s.artifacts.filter((a) => a.content !== null).length;
  r.log.print(
    `redacting the Report and ${String(artifacts)} artifact${artifacts === 1 ? "" : "s"}`,
  );
  let count = r.redactor.applyFields(s);
  for (const a of s.artifacts) {
    if (stopped()) {
      throw ErrInterruptedDuringRedaction;
    }
    count += r.redactor.applyArtifact(a);
    await turnOfTheEventLoop();
  }
  if (stopped()) {
    throw ErrInterruptedDuringRedaction;
  }
  for (const l of [
    envFilesNotReadLimitation(r.envFilesNotRead),
    npmrcNotFullyReadLimitation(r.npmrcNotFullyRead),
    envRuleLimitation({
      left: r.env.left,
      capped: r.env.cappedValues,
      wholeWord: r.env.wholeWord,
      unlisted: r.env.unlistedNames,
    }),
    valuesNotRedactedLimitation(
      r.scan.unread,
      r.prerequisites.includes(SecretsCheckID),
    ),
    shortSecretsLimitation(r.redactor.shortSecrets()),
  ]) {
    if (l !== null) {
      s.limitations.push(l);
    }
  }
  const [reason] = r.redactor.string(r.scan.reason);
  s.report_completeness.redaction = redactionOutcome(
    r.scan,
    reason,
    count,
    shownNames(r.env.left),
  );
  if (!s.report_completeness.redaction.applied) {
    // The Report's reason ends with the secret scan's own reason, which can
    // hold what a tool printed; the progress line stops before it.
    const outcome = redactionOutcome(r.scan, "", count);
    r.log.print(
      `warning: secret redaction is incomplete: ${outcome.reason ?? ""}`,
    );
  }
}

/**
 * explainInvalid adds to the error of a Report that failed its validation
 * what redaction did to the failing fields: which fields it rewrote and which
 * rule or source registered the values it replaced there, by name and never
 * by value.
 */
export function explainInvalid(r: RunState, err: InvalidReportError): void {
  const lines = r.redactor.explain(err.problems).map((line) => "  " + line);
  for (const line of lines) {
    err.addNotes(line);
  }
}

/**
 * redactionOutcome says whether redaction was applied. It was only if the
 * secret scan completed: otherwise secrets the scan would have found may
 * still be in the Report. Values from .npmrc files and the .env and Service
 * environment values that look like secrets (EnvRule) are redacted in any
 * case.
 */
export function redactionOutcome(
  scan: SecretScan,
  redactedReason: string,
  count: number,
  envNamesLeftReadable: readonly string[] = [],
): Redaction {
  const unread_values = scan.unread;
  const names = [...envNamesLeftReadable];
  if (scan.seen && scan.status === StatusCompleted) {
    return {
      applied: true,
      count,
      reason: null,
      unread_values,
      env_names_left_readable: names,
    };
  }
  let reason: string;
  if (!scan.seen) {
    reason =
      "no secret scan ran, so only values from .npmrc files and .env and Service environment values that look like secrets were redacted";
  } else {
    reason = `the secret scan did not complete (${scan.status}), so only values from .npmrc files and .env and Service environment values that look like secrets were redacted`;
    if (redactedReason !== "") {
      reason += ": " + redactedReason;
    }
  }
  return {
    applied: false,
    count,
    reason,
    unread_values,
    env_names_left_readable: names,
  };
}
