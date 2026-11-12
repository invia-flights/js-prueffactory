// A module for `node --import` that a process-seam test passes to the program:
// it makes the tool fail in a way no stand-in answer can. The tool already
// copes with every answer the stand-in docker gives (an answer it cannot read
// ends one Check, not the process), so the failures a bug could cause are
// injected here, at the moment the test names.
//
// The environment says what happens:
//   JSPF_FAIL_MODE    uncaught   an exception in a timer, outside every promise
//                     rejection  a promise nobody awaits rejects
//                     progress   the progress line below throws, inside the Run
//   JSPF_FAIL_RECORD  the record file of the stand-in docker (uncaught and
//                     rejection wait until it shows that a container started)
//   JSPF_FAIL_AFTER   the part of a container's name (uncaught, rejection) or
//                     the text of the progress line (progress)
import { readFileSync } from "node:fs";

import { Logger } from "../progress/progress.ts";

const mode = process.env.JSPF_FAIL_MODE ?? "";
const record = process.env.JSPF_FAIL_RECORD ?? "";
const after = process.env.JSPF_FAIL_AFTER ?? "";

const started = (): boolean => {
  try {
    return readFileSync(record, "utf8")
      .split("\x1e")
      .some((call) => call.startsWith("start") && call.includes(after));
  } catch {
    return false;
  }
};

if (mode === "uncaught" || mode === "rejection") {
  const poll = setInterval(() => {
    if (!started()) {
      return;
    }
    clearInterval(poll);
    if (mode === "uncaught") {
      setTimeout(() => {
        throw new Error("injected uncaught exception");
      }, 0);
    } else {
      void Promise.reject(new Error("injected unhandled rejection"));
    }
  }, 20);
  poll.unref();
} else if (mode === "progress") {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own this below
  const print = Logger.prototype.print;
  let failed = false;
  Logger.prototype.print = function (message: string): void {
    if (!failed && message.includes(after)) {
      failed = true;
      throw new Error("injected failure in the Run");
    }
    print.call(this, message);
  };
}
