// The engine's backstop for the trusted fields of the Report (spec 21).
//
// A coding agent that reads report.json relies on title, message, an
// execution's reason, a Service's reason and a Limitation's message to hold
// the tool's own words. Checks write those fields from fixed text and from
// the shown-text helpers. If one still writes project text into one of them,
// this step makes the field safe and counts the repair, so that the Report
// stays valid and a test can fail on the Check that did it.
//
// The fields that are project text by definition (expected, actual, a
// snippet's text, a test case's full title and an attempt's error) are not
// trusted. They are capped and cleaned of control characters, which does not
// count as a repair.
import { redacted } from "../checks/cut_redacted.ts";
import { cutUTF8, utf8Length } from "../gocompat/strings.ts";
import type { Logger } from "../progress/progress.ts";
import type { Redactor } from "../redact/redact.ts";
import {
  MaxProjectTextBytes,
  MaxTrustedTextBytes,
  MaxTrustedTitleBytes,
  type Set as ResultSet,
} from "../resultset/types.ts";

// Line breaks of every kind: the ones that end a line in text.
const lineBreaks = /\r\n|[\n\r\v\f\x85\u{2028}\u{2029}]/gu;
// What is dropped: control characters (Cc) and format characters (Cf), which
// hold the bidi controls and the zero-width characters.
const controlAndFormat = /[\p{Cc}\p{Cf}]/gu;
// What project text loses: control characters except line breaks and tabs.
// eslint-disable-next-line no-control-regex
const controlsButBreaksAndTabs = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu;
// Text made only of printable ASCII needs no change but the cap.
const printableAscii = /^[\x20-\x7e]*$/u;

/**
 * trustedText makes a trusted field safe: line breaks become spaces, control
 * and format characters are dropped, the known secrets are replaced again,
 * and the text is cut to cap bytes at a character boundary. Dropping a
 * character can join a secret that the first redaction did not match (a
 * zero-width space inside it), so the text is redacted once more after it
 * changed, and always before the cut.
 */
export function trustedText(
  redactor: Redactor,
  text: string,
  cap: number,
): string {
  let out = text;
  if (!printableAscii.test(out)) {
    out = out.replace(lineBreaks, " ").replace(controlAndFormat, "");
    if (out !== text) {
      out = redacted(redactor, out);
    }
  }
  return utf8Length(out) > cap ? cutUTF8(out, cap) : out;
}

/**
 * projectText bounds a field that is project text by definition: control
 * characters except line breaks and tabs are dropped, and the text is cut to
 * cap bytes at a character boundary.
 */
export function projectText(
  redactor: Redactor,
  text: string,
  cap: number,
): string {
  let out = text.replace(controlsButBreaksAndTabs, "");
  if (out !== text) {
    // Dropping a character can join a value that was not matched before.
    out = redacted(redactor, out);
  }
  return utf8Length(out) > cap ? cutUTF8(out, cap) : out;
}

/**
 * repairTrustedText normalises every trusted field of the result set and
 * returns how many it had to change. For each one it prints a line on stderr
 * that names the Check (or the Service) and the field, never the text. It
 * also bounds the fields that are project text by definition, without
 * counting them.
 */
export function repairTrustedText(
  s: ResultSet,
  log: Logger,
  redactor: Redactor,
): number {
  let repaired = 0;
  const trust = (
    owner: string,
    field: string,
    text: string,
    cap: number,
  ): string => {
    const fixed = trustedText(redactor, text, cap);
    if (fixed !== text) {
      repaired++;
      log.print(`warning: repaired trusted text of ${owner}: field ${field}`);
    }
    return fixed;
  };

  for (const e of s.checks) {
    if (e.reason !== null) {
      e.reason = trust(
        `check ${e.check_id}`,
        "checks.reason",
        e.reason,
        MaxTrustedTextBytes,
      );
    }
  }
  for (const f of s.findings) {
    const owner = `check ${f.check_id}`;
    f.title = trust(owner, "findings.title", f.title, MaxTrustedTitleBytes);
    f.message = trust(
      owner,
      "findings.message",
      f.message,
      MaxTrustedTextBytes,
    );
    if (f.expected !== null) {
      f.expected = projectText(redactor, f.expected, MaxProjectTextBytes);
    }
    if (f.actual !== null) {
      f.actual = projectText(redactor, f.actual, MaxProjectTextBytes);
    }
    for (const l of f.locations) {
      if (l.snippet !== null) {
        l.snippet.text = projectText(
          redactor,
          l.snippet.text,
          MaxProjectTextBytes,
        );
      }
    }
  }
  for (const sv of s.services) {
    if (sv.reason !== null) {
      sv.reason = trust(
        `Service ${sv.family}`,
        "services.reason",
        sv.reason,
        MaxTrustedTextBytes,
      );
    }
  }
  for (const l of s.limitations) {
    l.message = trust(
      l.check_id === null ? "the Run" : `check ${l.check_id}`,
      "limitations.message",
      l.message,
      MaxTrustedTextBytes,
    );
  }
  for (const tc of s.test_cases) {
    tc.full_title = projectText(redactor, tc.full_title, MaxProjectTextBytes);
    for (const a of tc.attempts) {
      if (a.error !== null) {
        a.error = projectText(redactor, a.error, MaxProjectTextBytes);
      }
    }
  }
  return repaired;
}
