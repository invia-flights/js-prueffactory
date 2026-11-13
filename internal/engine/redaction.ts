// The engine's side of redaction (Go: redaction.go): which values the Run
// registers and from where, the secret scan as a prerequisite of redaction,
// and what the Report says about it.
import { SecretsCheckID } from "../checks/security_secrets.ts";
import { Turns } from "../checks/turns.ts";
import type { Project } from "../discovery/discovery.ts";
import { turnOfTheEventLoop } from "../pace/pace.ts";
import { MaxTextOnlyValues } from "../redact/envregistry.ts";
import { MaxEnvFiles, snapshotEnvFiles } from "../redact/envfiles.ts";
import { EnvRule, snapshotNpmrcValues } from "../redact/redact.ts";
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
 * takeSecretScan collects what redaction needs from the secret scan's
 * result. The scan runs whether or not security.secrets is selected, because
 * redaction depends on the values it finds. When the Check is deselected it
 * is only a prerequisite: its Findings, Metrics and Limitations are dropped
 * and the Report shows it as deselected, as for any Check left out.
 */
export function takeSecretScan(r: RunState, res: ExecResult): ExecResult {
  if (res.p.entry.id !== SecretsCheckID) {
    return res;
  }
  r.scan = {
    seen: true,
    status: res.exec.status,
    reason: res.exec.reason ?? "",
    unread: res.unreadValues,
  };
  r.redactor.addAllFrom(gitleaksSource, res.redact);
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
 * collectNpmrcSecrets adds the tokens and passwords of the project's .npmrc
 * files to what is redacted. It reads the host-side Snapshot copy, so it has
 * to run before cleanup removes it.
 */
export function collectNpmrcSecrets(r: RunState): void {
  if (r.snap !== null) {
    r.redactor.addAllFrom(npmrcSource, snapshotNpmrcValues(r.snap.dir));
  }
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
 * or returns null when there are none.
 */
export function valuesNotRedactedLimitation(unread: number): Limitation | null {
  if (unread === 0) {
    return null;
  }
  const values =
    unread === 1
      ? "1 value that the secret scan flagged"
      : `${String(unread)} values that the secret scan flagged`;
  return {
    reason_code: "secret_values_not_redacted",
    message: `${values} could not be read, so ${unread === 1 ? "it is" : "they are"} not redacted. Check the Report for ${unread === 1 ? "it" : "them"} before you share it. The Findings of security.secrets say which matches these are, and report_completeness.redaction.unread_values holds the count.`,
    check_id: null,
    path: null,
  };
}

/** maxNamedEnv is how many variable names the Limitation lists. */
const maxNamedEnv = 10;

/**
 * envRuleLimitation tells the reader which rule decided what was redacted of
 * the project's environment values, when it left some readable. It returns
 * null when it left none.
 */
export function envRuleLimitation(
  left: readonly string[],
  capped = 0,
): Limitation | null {
  if (left.length === 0) {
    return null;
  }
  let names = left;
  let more = "";
  if (names.length > maxNamedEnv) {
    more = ` and ${String(names.length - maxNamedEnv)} more`;
    names = names.slice(0, maxNamedEnv);
  }
  const cap =
    capped === 0
      ? ""
      : ` ${String(capped)} secret-looking value${capped === 1 ? " was" : "s were"} left readable because the tool redacts at most ${String(MaxTextOnlyValues)} values of env files and Service environments.`;
  return {
    reason_code: "env_values_left_readable",
    message: `${EnvRule} Values of these variables were left readable: ${names.join(", ")}${more}.${cap} Secrets found by the secret scan and in .npmrc files are always redacted.`,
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
    envRuleLimitation(r.env.left, r.env.cappedValues),
    valuesNotRedactedLimitation(r.scan.unread),
  ]) {
    if (l !== null) {
      s.limitations.push(l);
    }
  }
  const [reason] = r.redactor.string(r.scan.reason);
  s.report_completeness.redaction = redactionOutcome(r.scan, reason, count);
  if (!s.report_completeness.redaction.applied) {
    r.log.print(
      `warning: secret redaction is incomplete: ${s.report_completeness.redaction.reason ?? ""}`,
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
): Redaction {
  const unread_values = scan.unread;
  if (scan.seen && scan.status === StatusCompleted) {
    return { applied: true, count, reason: null, unread_values };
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
  return { applied: false, count, reason, unread_values };
}
