"use strict";

// js-prueffactory's node:test reporter. `node --test` loads it with
// --test-reporter, and it learns where to write from the JSPF_EVENTS
// environment variable, the same one the Mocha reporter reads. It reads
// JSPF_EVENTS and JSPF_END_MARKER once, when it loads, and never again.
//
// It appends one JSON event per line and writes each line before it returns,
// so the results survive a crash or a timeout. A write that fails, as it does
// while the project's hooks mock the file system, does not lose the event: the
// line waits in a queue in memory (at most 16 MiB; an event that would grow it
// further is dropped), and the queue is written, in order, before every later
// event, before the end event and when the process exits. An event that cannot
// be turned into a line, because its error cannot be read, is replaced by a
// minimal event with the test's outcome and the note that its details were
// lost. The format is internal; the Go
// side (test_events.go) is its only reader, and it is the format of the Mocha
// reporter (mocha-reporter.js). Events:
//
//   found      a test that starts, before it runs
//   result     the final outcome of one test: passed, failed, skipped, todo
//   hook_fail  a hook that threw, with its scope
//   file_fail  a test file whose process failed as a whole: it did not load,
//              or it stopped before it was finished
//   end        the run finished
//
// found and result events also say which test a subtest belongs to: outerTest
// is the full title of the outermost test around it, "" when only `describe`
// suites are (a name pattern cannot select a subtest, so the Go side runs that
// test), and a result has subtestsFailed when the test failed only because a
// subtest did (that subtest carries the failure).
//
// Every text of an event, such as a test title, a full title, an error message
// or a stack, is cut to 16 KiB (cap), so that one line stays far below what the
// reader accepts and one huge title cannot hide the events after it.
//
// A test that node cancels because its suite failed gets a found event and no
// result, so it counts as never run. Tests of a file that did not load are not
// known. The reporter yields only what the tests wrote to stdout, because the
// destination ends up in the suite's log; stderr goes to stderr.
//
// It supports Node 22, 24 and 26: it uses only the events test:enqueue,
// test:start, test:pass, test:fail, test:stdout and test:stderr, and reads no
// field that the oldest of them lacks.

const fs = require("fs");
const path = require("path");
const util = require("util");

const MAX_TEXT = 16384;

const MAX_QUEUE = 16 * 1024 * 1024;

// The settings of the run, read once. A project that runs in this process
// (node --test-isolation=none) can assign a new object to process.env, and
// that must not hide the end of the run.
const eventsPath = process.env.JSPF_EVENTS || "";
const endMarker = process.env.JSPF_END_MARKER || "";

let fd = -1;
function openEvents() {
  if (fd >= 0 || eventsPath === "") return;
  try {
    fd = fs.openSync(eventsPath, "a");
  } catch {
    fd = -1;
  }
}
openEvents();

// The lines that could not be written yet, in order, and their size in bytes.
let queue = [];
let queuedBytes = 0;

// flush writes the queue, in order, up to the first write that fails. It says
// whether the queue is empty now.
function flush() {
  openEvents();
  if (fd < 0) return queue.length === 0;
  let written = 0;
  try {
    while (written < queue.length) {
      fs.writeSync(fd, queue[written]);
      queuedBytes -= Buffer.byteLength(queue[written]);
      written++;
    }
  } catch {
    // The file system may be mocked at this moment; the next event tries again.
  }
  queue = queue.slice(written);
  return queue.length === 0;
}

// write puts one line into the file after everything that came before it. When
// that fails the line joins the queue, unless the queue is full: only the end
// event, which is small and which tells the reader that the run finished,
// is always kept.
function write(line, essential) {
  if (flush() && fd >= 0) {
    try {
      fs.writeSync(fd, line);
      return;
    } catch {
      // A full disk or a mock must not turn into a test failure.
    }
  }
  const bytes = Buffer.byteLength(line);
  if (!essential && queuedBytes + bytes > MAX_QUEUE) return;
  queue.push(line);
  queuedBytes += bytes;
}

// emit writes the event that build returns. When build or JSON.stringify
// throws, because an error is not what node promises, the event that lost
// returns is written instead, and none when that fails too.
function emit(build, lost, essential) {
  if (eventsPath === "") return;
  let line;
  try {
    line = JSON.stringify(build()) + "\n";
  } catch {
    try {
      if (lost) line = JSON.stringify(lost()) + "\n";
    } catch {
      line = undefined;
    }
  }
  if (line !== undefined) write(line, essential);
}

if (eventsPath !== "") {
  process.on("exit", () => {
    try {
      flush();
    } catch {
      // Nothing is left to report to at this point.
    }
  });
}

// safe is what fn returns, or fallback when fn throws.
function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// lostError is the error of an event whose details could not be read.
function lostError(what) {
  return {
    name: "Error",
    message:
      "The details of this " +
      what +
      " were lost: the reporter could not read them.",
    stack: "",
  };
}

// cap cuts a text to MAX_TEXT UTF-16 code units, the limit of one test title,
// error message, stack or output text in an event. It never cuts a surrogate
// pair in two: a pair that would be cut is left out whole.
function cap(text) {
  const s = String(text);
  if (s.length <= MAX_TEXT) return s;
  const last = s.charCodeAt(MAX_TEXT - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_TEXT - 1 : MAX_TEXT);
}

function show(value) {
  if (typeof value === "string") return cap(value);
  try {
    return cap(
      util.inspect(value, {
        depth: 8,
        maxArrayLength: 200,
        maxStringLength: 4096,
        breakLength: 100,
        sorted: true,
      }),
    );
  } catch {
    return cap(String(value));
  }
}

// serializeError turns the error of a failed test, which node wraps in a
// TestError whose `cause` is what the test threw, into the event's error.
function serializeError(wrapper) {
  if (wrapper === undefined || wrapper === null) return null;
  const cause =
    wrapper.cause !== null && typeof wrapper.cause === "object"
      ? wrapper.cause
      : null;
  const hasMessage = cause && typeof cause.message === "string";
  const out = {
    name: cap(
      cause && typeof cause.name === "string"
        ? cause.name
        : typeof wrapper.name === "string"
          ? wrapper.name
          : "Error",
    ),
    message: cap(
      hasMessage
        ? cause.message
        : wrapper.message !== undefined
          ? wrapper.message
          : String(wrapper),
    ),
    stack:
      cause && typeof cause.stack === "string" && cause.stack !== "undefined"
        ? cap(cause.stack)
        : "",
  };
  if (
    cause &&
    cause.showDiff !== false &&
    ("expected" in cause || "actual" in cause)
  ) {
    if (cause.expected !== undefined) out.expected = show(cause.expected);
    if (cause.actual !== undefined) out.actual = show(cause.actual);
  }
  return out;
}

const cwd = process.cwd();

function absolute(file) {
  return file ? path.resolve(cwd, String(file)) : "";
}

// isFileTest is true for the test node makes up for each test file: it runs the
// file's process and has the file's own path as its name.
function isFileTest(data) {
  if (data.nesting !== 0 || data.line !== 1 || data.column !== 1 || !data.file)
    return false;
  return (
    data.name === path.relative(cwd, absolute(data.file)) ||
    data.name === absolute(data.file)
  );
}

function keyOf(data) {
  return [absolute(data.file), data.line, data.column, data.name].join(
    "\u0000",
  );
}

function hookTypeOf(message) {
  const m = /failed running (\w+) hook/.exec(String(message));
  return m ? m[1] : "";
}

async function* JspfReporter(source) {
  // What each file has started, by nesting, so that a test knows the names of
  // the suites around it. Tests of one file run one after the other, and
  // events of different files do not share a stack.
  const stacks = new Map();
  // Whether each of those is a test (true) or a suite: a name pattern can
  // address a test that has no test around it, and the Go side asks for it.
  const testAt = new Map();
  const kinds = new Map(); // keyOf -> 'test' | 'suite', from test:enqueue
  const stderrOf = new Map(); // absolute file -> the tail of its stderr

  function pathOf(data) {
    const stack = stacks.get(absolute(data.file)) || [];
    return stack.slice(0, data.nesting || 0).filter((n) => n !== undefined);
  }

  // outerTestOf is the full title of the outermost test around the one of
  // data, or "" when only suites are around it. A kind that is not known
  // counts as a test: the Go side then runs the wider test, never none.
  function outerTestOf(data) {
    const file = absolute(data.file);
    const stack = stacks.get(file) || [];
    const isTest = testAt.get(file) || [];
    const nesting = data.nesting || 0;
    for (let i = 0; i < nesting; i++) {
      if (stack[i] !== undefined && isTest[i] === true) {
        return cap(stack.slice(0, i + 1).join(" "));
      }
    }
    return "";
  }

  function describe(data) {
    const suitePath = pathOf(data);
    return {
      file: absolute(data.file),
      title: cap(data.name),
      fullTitle: cap(suitePath.concat(data.name).join(" ")),
      suitePath: suitePath.map(cap),
      outerTest: safe(() => outerTestOf(data), ""),
    };
  }

  function start(data) {
    if (isFileTest(data)) return;
    const file = absolute(data.file);
    if (!stacks.has(file)) stacks.set(file, []);
    const stack = stacks.get(file);
    if (!testAt.has(file)) testAt.set(file, []);
    const isTest = testAt.get(file);
    stack.length = data.nesting || 0;
    isTest.length = data.nesting || 0;
    stack[data.nesting || 0] = data.name;
    isTest[data.nesting || 0] = kinds.get(keyOf(data)) !== "suite";
    if (kinds.get(keyOf(data)) === "suite") return;
    emit(
      () => Object.assign({ ev: "found" }, describe(data)),
      () => ({
        ev: "found",
        file: safe(() => absolute(data.file), ""),
        title: safe(() => cap(data.name), ""),
        fullTitle: "",
        suitePath: [],
      }),
    );
  }

  function fileResult(data, details) {
    const failure = details.error;
    // The tests of the file carry their own failures.
    if (!failure || failure.failureType === "subtestsFailed") return;
    emit(
      () => ({
        ev: "file_fail",
        file: absolute(data.file),
        err: serializeError(failure),
        text: cap(stderrOf.get(absolute(data.file)) || ""),
      }),
      () => ({
        ev: "file_fail",
        file: safe(() => absolute(data.file), ""),
        err: lostError("failure"),
        text: "",
      }),
    );
  }

  function hookFailure(data, failure, scopePath) {
    const type = safe(() => hookTypeOf(failure.message), "");
    emit(
      () => ({
        ev: "hook_fail",
        title: type ? `"${type}" hook` : "hook",
        hookType: type,
        scope: scopePath.length ? cap(scopePath.join(" ")) : "{root}",
        scopePath: scopePath.map(cap),
        file: absolute(data.file),
        err: serializeError(failure),
      }),
      () => ({
        ev: "hook_fail",
        title: type ? `"${type}" hook` : "hook",
        hookType: type,
        scope: "",
        scopePath: [],
        file: safe(() => absolute(data.file), ""),
        err: lostError("hook failure"),
      }),
    );
    return type;
  }

  function finish(data, passed) {
    const details = data.details || {};
    if (isFileTest(data)) {
      if (!passed) fileResult(data, details);
      return;
    }
    const failure = passed ? null : details.error;
    if (details.type === "suite") {
      if (failure && failure.failureType === "hookFailed") {
        hookFailure(data, failure, describe(data).suitePath.concat(data.name));
      }
      return;
    }
    const info = describe(data);
    // The error is read inside the event, so that one that cannot be read
    // costs the details of one test and no more.
    const result = (outcome, errorOf) => {
      // A test that fails only because a subtest failed has no failure of its
      // own: the subtest carries it, and the Go side gives the test no Finding.
      const subtestsFailed = safe(
        () => !!errorOf && errorOf.failureType === "subtestsFailed",
        false,
      );
      emit(
        () =>
          Object.assign(
            {
              ev: "result",
              outcome,
              duration: Math.round(details.duration_ms || 0),
              err: errorOf ? serializeError(errorOf) : null,
              subtestsFailed,
            },
            info,
          ),
        () =>
          Object.assign({}, info, {
            ev: "result",
            outcome,
            duration: 0,
            err: errorOf ? lostError("failure") : null,
            subtestsFailed,
          }),
      );
    };
    if (passed) {
      result(data.skip ? "skipped" : data.todo ? "todo" : "passed", null);
      return;
    }
    switch (failure && failure.failureType) {
      case "cancelledByParent":
        // Never run: the suite around it failed or was cancelled.
        return;
      case "hookFailed": {
        const type = hookFailure(data, failure, info.suitePath);
        // A test whose beforeEach failed never ran. One whose afterEach
        // failed did run, and node counts it as failed.
        if (type === "afterEach" || type === "after") result("failed", failure);
        return;
      }
      default:
        result(data.skip ? "skipped" : data.todo ? "todo" : "failed", failure);
    }
  }

  try {
    for await (const event of source) {
      try {
        const data = event.data;
        switch (event.type) {
          case "test:enqueue":
            kinds.set(keyOf(data), data.type);
            break;
          case "test:start":
            start(data);
            break;
          case "test:pass":
            finish(data, true);
            break;
          case "test:fail":
            finish(data, false);
            break;
          case "test:stdout":
            yield data.message;
            break;
          case "test:stderr": {
            const file = absolute(data.file);
            stderrOf.set(file, (stderrOf.get(file) || "") + data.message);
            if (stderrOf.get(file).length > 2 * MAX_TEXT)
              stderrOf.set(file, stderrOf.get(file).slice(-MAX_TEXT));
            process.stderr.write(data.message);
            break;
          }
          default:
            break;
        }
      } catch {
        // A reporter that throws would hide the results of the project's tests.
      }
    }
  } finally {
    // No list of open resources: every test file runs in its own process, and
    // this one is only the parent.
    emit(() => ({ ev: "end" }), undefined, true);
    if (endMarker !== "") {
      // Tells the Go side that all results are written: from now on the
      // process has a grace period to exit.
      try {
        fs.writeSync(2, endMarker + "\n");
      } catch {
        try {
          // A mocked file system refuses the write above; the stream may not.
          process.stderr.write(endMarker + "\n");
        } catch {
          // The grace period is a safeguard and must not turn into a failure.
        }
      }
    }
  }
}

module.exports = JspfReporter;
