// The plain, timestamped progress lines of a Run on stderr. The lines have no
// ANSI codes and need no TTY. A CI log is as safe as the Report: a line holds
// the Check ID, the Context, the status, the reason code and the duration, and
// the text of a tool never; whatever free text still reaches a line passes the
// Run's redaction first.

import type { Writable } from "node:stream";

import { formatRFC3339 } from "../gocompat/json.ts";

export class Logger {
  readonly #w: Writable;
  readonly #now: () => Date;
  #redact: (text: string) => string = (text) => text;

  /** A Logger that writes to w. Without a clock it uses the current time. */
  constructor(w: Writable, now: () => Date = () => new Date()) {
    this.#w = w;
    this.#now = now;
  }

  /**
   * redactWith sets how the text of every line that follows is redacted, with
   * the values the Run knows by then. A Run sets it when it starts; until
   * then, and in a process without a Run, a line is printed as given.
   */
  redactWith(redact: (text: string) => string): void {
    this.#redact = redact;
  }

  /**
   * print writes one line: a UTC timestamp, a space and the message (Go's
   * Printf with the message already formatted). The message is redacted
   * first, so that a value with a line break is found whole. Control characters, including
   * escape sequences, are replaced so text from the project can never move
   * the cursor or colour the terminal.
   */
  print(message: string): void {
    // eslint-disable-next-line no-control-regex
    const clean = this.#redact(message).replace(/[\x00-\x1f\x7f]/g, " ");
    this.#w.write(`${formatRFC3339(this.#now())} ${clean}\n`);
  }
}
