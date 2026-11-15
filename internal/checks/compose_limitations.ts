// The Limitations of Discovery about the compose files of the project root:
// a file that was not read, a file that contributed nothing and the keys the
// Run does not follow. The Report (engine/services.ts) and `list-checks` build
// them here, so both say the same words.
import type { ComposeKey } from "../discovery/compose.ts";
import type { Project } from "../discovery/discovery.ts";
import type { Redactor } from "../redact/redact.ts";
import { quote } from "../resultset/quote.ts";
import {
  composeFilesNotUsed,
  composeKeysNotFollowed,
} from "../resultset/reason_codes.ts";
import { redactedQuotedTitle, redactedShorten } from "./cut_redacted.ts";
import { shownPath } from "./shown_text.ts";
import { shownService } from "./service_not_started.ts";

/** composeFileUnreadable is the code of the Limitation for a compose file that was not read. */
export const composeFileUnreadable = "compose_file_unreadable";

/** ComposeLimitation is a Limitation of Discovery about the compose files. */
export interface ComposeLimitation {
  reason_code: string;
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
const composeParserTextBytes = 200;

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
