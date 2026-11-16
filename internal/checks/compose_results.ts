// This file turns what `docker compose config` printed into Findings (Go:
// compose_results.go).
import { redactedTitle } from "./cut_redacted.ts";
import { sortStrings, trimSpace } from "../gocompat/strings.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  ConfidenceConfirmed,
  ConfidenceSuspected,
  type Finding,
  KindDefect,
  KindHint,
  SeverityError,
  SeverityWarning,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import type { ComposeSet } from "./compose_sets.ts";
import { type Input, untrusted } from "./input.ts";
import { readGuarded } from "./readcap.ts";
import { snapshotMount, snapshotPath } from "./repo_tools.ts";
import { composeID } from "./repository_compose.ts";
import { shownEnvName, shownPath } from "./shown_text.ts";
import { UnreadableOutput } from "./tool_output.ts";

const ruleComposeInvalid = "compose.invalid";
const ruleComposeVariableMissing = "compose.variable-missing";

// composeUnset matches compose's warning about a variable without a value.
// The message sits in a quoted `msg="..."` field, so its quotes are escaped.
// It starts only at "The " and its class cannot run into what follows it,
// so it does not backtrack.
const composeUnset = /The \\?"([^"\\]+)\\?" variable is not set/;
// composeRequired matches the error of a `${NAME:?message}` entry. Go's \S
// is anything but tab, newline, form feed, carriage return and space.
const composeRequired = /required variable ([^\t\n\f\r ]+) is missing a value/;
// cliProblem matches the Docker CLI's own complaints: a command it does not
// know ("docker: unknown command: docker compose"), a flag it does not know
// and its usage text. Compose never starts a message about a set with them.
const cliProblem = /^(?:docker: |unknown (?:shorthand )?flag|Usage:)/;

/**
 * composeSetLabel names a set in trusted text: its files, each only when it
 * looks like a path.
 */
export function composeSetLabel(set: ComposeSet): string {
  return set.files.map(shownPath).join(" with ");
}

/**
 * composeSetFindings reads what one `docker compose config` run of a set
 * printed. A variable that has no value is a warning, wherever compose
 * mentions it: in a warning, when it goes on with a blank string, or in an
 * error, when the entry requires it. Any other error is an error without a
 * Gate, and compose's message goes into untrusted Evidence only.
 */
export function composeSetFindings(
  input: Input,
  set: ComposeSet,
  exitCode: number,
  stderr: string,
): Finding[] {
  const variables = new Map<string, string>(); // name -> the line that named it
  let stoppedAtVariable = false;
  const errLines: string[] = [];
  for (const raw of stderr.split("\n")) {
    const line = trimSpace(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    if (line === "") continue;
    const m = composeUnset.exec(line);
    const r = composeRequired.exec(line);
    if (m !== null) {
      const name = m[1] ?? "";
      if (!variables.has(name)) variables.set(name, line);
    } else if (r !== null) {
      const name = r[1] ?? "";
      if (!variables.has(name)) variables.set(name, line);
      stoppedAtVariable = true;
    } else if (line.startsWith("time=") && line.includes("level=warning")) {
      // Any other warning, such as an obsolete attribute, is not a Finding.
    } else {
      errLines.push(line);
    }
  }

  // Compose says that a set is invalid with an exit code and a message about
  // the set. An exit code without any message, or the Docker CLI's own
  // complaint about its command line, says nothing about the set.
  if (exitCode !== 0 && errLines.length === 0 && !stoppedAtVariable) {
    throw new UnreadableOutput(
      "docker compose exited with an error code and printed no message",
      "it exits with an error but prints no message about the compose set",
    );
  }
  if (exitCode !== 0 && errLines.some((l) => cliProblem.test(l))) {
    throw new UnreadableOutput(
      "docker compose printed a complaint of the Docker CLI",
      "it prints a complaint of the Docker CLI instead of a message about the compose set",
    );
  }
  const out: Finding[] = [];
  if (exitCode !== 0 && (errLines.length > 0 || !stoppedAtVariable)) {
    out.push(composeInvalid(input, set, errLines));
  }
  const used = new Map<string, Set<string>>();
  for (const name of sortStrings([...variables.keys()])) {
    const line = variables.get(name) ?? "";
    out.push(
      composeVariable(
        input,
        set,
        name,
        line,
        stoppedAtVariable && exitCode !== 0,
        variableFile(input, set, name, line, used),
      ),
    );
  }
  return out;
}

/** maxVariableFileBytes is how much of a compose file is read to find the variables it uses. */
const maxVariableFileBytes = 1 << 20;

/** variableUse matches `$NAME` and `${NAME` of a compose file; it has no nested repeat. */
const variableUse = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * variableFile is the file of the set a missing variable belongs to: the file
 * that compose names in its message when it names one of the set's, else the
 * first file of the set (in the order compose reads them: base, override,
 * additive) whose text uses the variable as `$NAME` or `${NAME`, else the
 * first file of the set. Compose's warning about a variable names no file, so
 * the text of the files decides there; each file is read once per set and
 * scanned once, so the work does not grow with the number of variables.
 */
function variableFile(
  input: Input,
  set: ComposeSet,
  name: string,
  line: string,
  used: Map<string, Set<string>>,
): string {
  const named = set.files.find((f) => line.includes(snapshotPath(f)));
  if (named !== undefined) {
    return named;
  }
  for (const f of set.files) {
    let names = used.get(f);
    if (names === undefined) {
      names = new Set();
      const read = readGuarded(input.snapshotDir, f, {
        limit: maxVariableFileBytes,
        over: "truncate",
      });
      if (read.kind === "ok") {
        const text = Buffer.from(read.data).toString("utf8");
        for (const m of text.matchAll(variableUse)) {
          names.add(m[1] ?? "");
        }
      }
      used.set(f, names);
    }
    if (names.has(name)) {
      return f;
    }
  }
  return set.files[0] ?? "";
}

/**
 * composeText is compose's message as Evidence: the container's path of the
 * Snapshot is dropped, so files read as the project spells them.
 */
function composeText(lines: readonly string[]): string {
  return lines.join("\n").replaceAll(snapshotMount + "/", "");
}

function composeInvalid(
  input: Input,
  set: ComposeSet,
  lines: string[],
): Finding {
  const text = composeText(lines);
  // The file compose names, when it names one of the set's.
  const joined = lines.join("\n");
  const at =
    set.files.find((f) => joined.includes(snapshotPath(f))) ??
    set.files[0] ??
    "";
  const label = composeSetLabel(set);
  const first = set.files[0] ?? "";
  return newFinding({
    check_id: composeID,
    context_id: input.context.id,
    rule_id: ruleComposeInvalid,
    fingerprint: newFingerprint(
      composeID,
      ruleComposeInvalid,
      first,
      set.files.join("+"),
    ),
    kind: KindDefect,
    severity: SeverityError,
    confidence: ConfidenceConfirmed,
    title: redactedTitle(input.redactor, "Invalid compose set " + label),
    message: `docker compose config rejects the compose set ${label}, so docker compose cannot start it. Compose's message is in the Evidence.`,
    locations: [input.location("primary", at, 0, 0)],
    evidence: [untrusted("tool_output", text, "docker compose")],
    reproduction: input.reproduction(composeID),
  });
}

function composeVariable(
  input: Input,
  set: ComposeSet,
  name: string,
  line: string,
  stopped: boolean,
  at: string,
): Finding {
  const shown = shownEnvName(name);
  const label = composeSetLabel(set);
  let msg = `The compose set ${label} uses the variable ${shown}, which neither the project's .env file nor a default in the compose file answers, and the Run passes no environment variables of the host. This is only a warning, because a CI system may set it.`;
  if (stopped) {
    msg +=
      " Compose stopped at this variable, so the rest of the set was not validated.";
  }
  return newFinding({
    check_id: composeID,
    context_id: input.context.id,
    rule_id: ruleComposeVariableMissing,
    fingerprint: newFingerprint(
      composeID,
      ruleComposeVariableMissing,
      at,
      set.files.join("+") + " " + name,
    ),
    kind: KindHint,
    severity: SeverityWarning,
    confidence: ConfidenceSuspected,
    title: redactedTitle(
      input.redactor,
      "Compose variable " + shown + " has no value",
    ),
    message: msg,
    locations: [input.location("primary", at, 0, 0)],
    evidence: [untrusted("tool_output", composeText([line]), "docker compose")],
    reproduction: input.reproduction(composeID),
  });
}
