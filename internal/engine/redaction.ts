// The engine's side of redaction (Go: redaction.go): which values the Run
// registers and from where, the secret scan as a prerequisite of redaction,
// and what the Report says about it.
import { SecretsCheckID } from "../checks/security_secrets.ts";
import { shownEnvName } from "../checks/shown_text.ts";
import { Turns } from "../checks/turns.ts";
import type { Project } from "../discovery/discovery.ts";
import { MaxEnvNames, MaxTextOnlyValues } from "../redact/envregistry.ts";
import { MaxEnvFiles, snapshotEnvFiles } from "../redact/envfiles.ts";
import { sortStrings } from "../gocompat/strings.ts";
import {
  EnvRule,
  MinLength,
  snapshotNpmrcValues,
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
 * redactSet removes every known secret from the result set and its artifacts
 * and records what happened in report_completeness. It runs before finalize,
 * so digests, sizes and the capped evidence all come from redacted text.
 */
export function redactSet(r: RunState, s: ResultSet): void {
  const count = r.redactor.apply(s);
  for (const l of [
    envFilesNotReadLimitation(r.envFilesNotRead),
    envRuleLimitation({
      left: r.env.left,
      capped: r.env.cappedValues,
      wholeWord: r.env.wholeWord,
      unlisted: r.env.unlistedNames,
    }),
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
  envNamesLeftReadable: readonly string[] = [],
): Redaction {
  const names = [...envNamesLeftReadable];
  if (scan.seen && scan.status === StatusCompleted) {
    return {
      applied: true,
      count,
      reason: null,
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
  return { applied: false, count, reason, env_names_left_readable: names };
}
