// The Limitations of Discovery about the compose files of the project root:
// a file that was not read, a file that contributed nothing and the keys the
// Run does not follow. The Report (engine/services.ts) and `list-checks` build
// them here, so both say the same words.
import type { ComposeKey } from "../discovery/compose.ts";
import type { Project } from "../discovery/discovery.ts";
import type { Redactor } from "../redact/redact.ts";
import { quote } from "../resultset/quote.ts";
import {
  composeFileUnreadable,
  composeFilesNotUsed,
  composeKeysNotFollowed,
  type ReasonCode,
} from "../resultset/reason_codes.ts";
import { redactedQuotedTitle, redactedShorten } from "./cut_redacted.ts";
import { shownPath } from "./shown_text.ts";
import { shownService } from "./service_not_started.ts";

/** ComposeLimitation is a Limitation of Discovery about the compose files. */
export interface ComposeLimitation {
  reason_code: ReasonCode;
  check_id: null;
  path: string;
  message: string;
}

/**
 * composeLimitations are the Limitations of Discovery about the compose files
 * of the project root, in the order: files not read, files not used, keys not
 * followed. Text of the project goes through the Redactor and the shown-text
 * helpers.
 */
export function composeLimitations(
  proj: Pick<
    Project,
    "composeProblems" | "composeFilesNotUsed" | "composeKeysNotFollowed"
  >,
  redactor: Redactor,
): ComposeLimitation[] {
  const out: ComposeLimitation[] = [];
  for (const p of proj.composeProblems) {
    out.push({
      reason_code: composeFileUnreadable,
      check_id: null,
      path: p.path,
      message: `The compose file ${shownPath(p.path)} was not read: ${composeProblemText(redactor, p)}. Services it declares are missing from this Run.`,
    });
  }
  for (const n of proj.composeFilesNotUsed) {
    out.push({
      reason_code: composeFilesNotUsed,
      check_id: null,
      path: n.path,
      message: n.message,
    });
  }
  for (const k of proj.composeKeysNotFollowed) {
    out.push({
      reason_code: composeKeysNotFollowed,
      check_id: null,
      path: k.path,
      message:
        k.service === null
          ? `The compose file ${shownPath(k.path)} has a top-level \`include\`, which the Run does not follow: the Services of the included files are missing from this Run.`
          : `The compose service ${shownService(k.service)} uses ${k.keys.map((key) => `\`${key}\``).join(", ")}, which the Run does not follow: ${k.keys.map(effect).join("; ")}.`,
    });
  }
  return out;
}

/**
 * ComposeProblemListing is a compose file that was not read, as `list-checks`
 * shows it: the file, the first error with its line and how many errors
 * follow it.
 */
export interface ComposeProblemListing {
  path: string;
  /** line is the 1-based line of the first error, or 0 when none is known (a file that could not be read at all). */
  line: number;
  /** error is the first error as shown text: a capped code span for words of the YAML parser, the fixed cause otherwise. */
  error: string;
  /** more counts the errors after the first that the tool kept or counted. */
  more: number;
}

/** errorLine matches the start of a YAML parser message: its line, with or without the parser's name. */
const errorLine = /^(?:yaml: )?line (\d+): /;

/**
 * listedComposeProblems are the compose files of the project root that were
 * not read, each with the first error and its line. The words of the YAML
 * parser quote the file, so they pass the Redactor and the cap of a quoted
 * title, as in the Limitation.
 */
export function listedComposeProblems(
  proj: Pick<Project, "composeProblems">,
  redactor: Redactor,
): ComposeProblemListing[] {
  return proj.composeProblems.map((p) => {
    const path = shownPath(p.path);
    const first = p.messages[0];
    if (first !== undefined) {
      const [line, rest] = splitLine(first);
      return {
        path,
        line,
        error: redactedQuotedTitle(redactor, rest),
        more: p.messages.length - 1 + p.more,
      };
    }
    if (!p.reason.startsWith(notValid)) {
      return { path, line: 0, error: p.reason, more: 0 };
    }
    const [line, rest] = splitLine(p.reason.slice(notValid.length));
    return {
      path,
      line,
      error: quote(redactedShorten(redactor, rest, composeParserTextBytes)),
      more: 0,
    };
  });
}

/** splitLine takes the line number off the start of a parser message: 0 and the whole text when there is none. */
function splitLine(message: string): [number, string] {
  const m = errorLine.exec(message);
  return m === null ? [0, message] : [Number(m[1]), message.slice(m[0].length)];
}

/** effect says in fixed words what the Run does with a key it does not follow. */
function effect(key: ComposeKey): string {
  switch (key) {
    case "include":
      return "the Services of the included files are missing";
    case "extends":
      return "what the service extends is not merged into it";
    case "env_file":
      return "the variables of its env_file are not added to its environment";
    case "profiles":
      return "the service counts as if its profile were active";
  }
}

const notValid = "it is not valid YAML of the compose format: ";

/** composeParserTextBytes is the most of the YAML parser's own words (they quote the file) that a Limitation shows. */
export const composeParserTextBytes = 200;

/**
 * composeProblemText is why a compose file was not read, for a Limitation. A
 * file that does not fit the compose format shows its first messages, each
 * with its line and each a capped code span of its own, then how many more
 * there were. The rest of what the YAML parser says quotes text of the file,
 * so it stands in a capped code span too. The other reasons of Discovery name
 * no path of the host.
 */
function composeProblemText(
  redactor: Redactor,
  p: Project["composeProblems"][number],
): string {
  if (p.messages.length > 0) {
    const shown = p.messages.map((m) => redactedQuotedTitle(redactor, m));
    if (p.more > 0) shown.push(`and ${String(p.more)} more`);
    return notValid + shown.join("; ");
  }
  return p.reason.startsWith(notValid)
    ? notValid +
        quote(
          redactedShorten(
            redactor,
            p.reason.slice(notValid.length),
            composeParserTextBytes,
          ),
        )
    : p.reason;
}
