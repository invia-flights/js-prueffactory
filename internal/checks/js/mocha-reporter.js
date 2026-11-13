"use strict";

// js-prueffactory's Mocha reporter. Mocha loads it with --reporter, and it
// learns where to write from the JSPF_EVENTS environment variable, because a
// reporter option from the project's config file can beat the command line.
// It reads JSPF_EVENTS and JSPF_END_MARKER, and the settings file next to it
// (reporter-settings.json), once, when it loads, and never again: a project's
// hook can replace process.env.
//
// It appends one JSON event per line and writes each line before it returns,
// so the results survive a crash or a timeout. A write that fails, as it does
// while the project's hooks mock the file system, does not lose the event: the
// line waits in a queue in memory (at most 16 MiB; an event that would grow it
// further is dropped), and the queue is written, in order, before every later
// event, before the end event and when the process exits. An event that cannot
// be turned into a line, because its error or its test cannot be read, is
// replaced by a minimal event with the test's ID, its outcome and the note
// that its details were lost. The format is internal; the
// host (test_events.ts) is its only reader. Events:
//
//   config     what the project's own configuration says about bail and dry-run, which
//              the run overrides, and whether a config file sets grep or invert,
//              which the command that re-runs one test has to override
//   found      every test of the loaded files, before Mocha runs or filters any
//   partial    the tests were not all announced, and why
//   result     the final outcome of one test
//   retry      a failed attempt of a test that Mocha tries again
//   hook_fail  a hook that threw, with its scope
//   end        the run finished, with the resources still open, from
//              process.getActiveResourcesInfo()
//   forced_exit  the process was still alive the waiting time after the end
//              event, so the reporter ended it, with the resources still open
//
// A Mocha process whose tests leave a handle open does not exit by itself, and
// Node writes coverage data only when a process ends by itself. So when the
// end event is written, a timer starts that does not keep the process alive.
// If the process still runs after the waiting time (30 seconds), the reporter writes forced_exit
// and ends the process with the exit code Mocha would have used, the number of
// failed tests, so that Node writes the coverage data. The host stops the
// container later as the backstop for a process that blocks its exit.
//
// Every text of an event, such as a test title, a full title, an error message
// or a stack, is cut to 16 KiB (cap), so that one line stays far below what the
// reader accepts and one huge title cannot hide the events after it.
//
// It supports Mocha 9 to 12 and uses nothing from Mocha but the runner's
// events and the suite objects it hands over.

const fs = require("fs");
const path = require("path");
const util = require("util");

const MAX_TEXT = 16384;

const MAX_QUEUE = 16 * 1024 * 1024;

// The settings of the run, read once. A hook that assigns a new object to
// process.env must not hide the end of the run.
const eventsPath = process.env.JSPF_EVENTS || "";
const endMarker = process.env.JSPF_END_MARKER || "";

// How long after the end event a process may run on before the reporter ends
// it: the limit reporterQuietMs of the Run, which the tool writes into
// reporter-settings.json next to this file. A file that is missing, cannot be
// read or holds no positive whole number leaves the default, which is the
// limit's default. No environment variable changes it: a project can set one
// in its own test script.
const DEFAULT_QUIET_MS = 30000;
const exitAfterMs = (function () {
  try {
    const settings = JSON.parse(
      fs.readFileSync(path.join(__dirname, "reporter-settings.json"), "utf8"),
    );
    const given = settings.reporterQuietMs;
    if (Number.isSafeInteger(given) && given > 0) return given;
  } catch {
    // No settings file, or a file that is not JSON: the default holds.
  }
  return DEFAULT_QUIET_MS;
})();

// The timer and the exit of the project may be replaced, by fake timers or a
// stub of process.exit, so the reporter keeps its own.
const realSetTimeout = setTimeout;
const realExit = process.exit.bind(process);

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
// throws, because a test or an error is not what Mocha promises, the event
// that lost returns is written instead, and none when that fails too.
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

function serializeError(err) {
  if (err === undefined || err === null) return null;
  const out = {
    name: cap(typeof err.name === "string" ? err.name : typeof err),
    message: cap(err.message !== undefined ? err.message : String(err)),
    stack: typeof err.stack === "string" ? cap(err.stack) : "",
  };
  if (
    err.showDiff !== false &&
    ("expected" in Object(err) || "actual" in Object(err))
  ) {
    if (err.expected !== undefined) out.expected = show(err.expected);
    if (err.actual !== undefined) out.actual = show(err.actual);
  }
  return out;
}

function titlesOf(suite) {
  const titles = [];
  for (let s = suite; s && !s.root; s = s.parent) titles.unshift(s.title);
  return titles;
}

function fileOf(runnable) {
  for (let s = runnable; s; s = s.parent) {
    if (s.file) return s.file;
  }
  return "";
}

function fullTitleOf(test) {
  return typeof test.fullTitle === "function"
    ? test.fullTitle()
    : titlesOf(test.parent).concat(test.title).join(" ");
}

function describe(test) {
  return {
    file: fileOf(test),
    title: cap(test.title),
    fullTitle: cap(fullTitleOf(test)),
    suitePath: titlesOf(test.parent).map(cap),
  };
}

// A test is focused when it or a suite around it is marked .only.
function isFocused(test) {
  const own = test.parent && test.parent._onlyTests;
  if (own && own.indexOf(test) !== -1) return true;
  for (let s = test.parent; s && s.parent; s = s.parent) {
    const only = s.parent._onlySuites;
    if (only && only.indexOf(s) !== -1) return true;
  }
  return false;
}

// The project's own bail and dry-run settings, from its config files,
// package.json and MOCHA_OPTIONS, as Mocha itself reads them. The run switches
// both off with --no-bail and, for a Mocha that knows the option,
// --no-dry-run at the end of the command line. Those win over all of them, so
// the reporter reads the options again without them. Mocha's option loader
// sits in lib/cli/options.js, or options.cjs from Mocha 12 on.
function projectSettings() {
  try {
    const mochaDir = path.resolve(path.dirname(process.argv[1]), "..");
    const argv = process.argv.slice(2);
    while (
      argv.length > 0 &&
      (argv[argv.length - 1] === "--no-bail" ||
        argv[argv.length - 1] === "--no-dry-run")
    ) {
      argv.pop();
    }
    for (const name of ["options.js", "options.cjs"]) {
      const file = path.join(mochaDir, "lib", "cli", name);
      if (!fs.existsSync(file)) continue;
      const loader = require(file);
      const opts = loader.loadOptions(argv);
      const filter = configFilter(loader, argv);
      return {
        bail: opts.bail === true,
        dryRun: opts["dry-run"] === true,
        grep: filter.grep,
        invert: filter.invert,
      };
    }
  } catch {
    // Without an answer the Report says nothing about them.
  }
  return undefined;
}

// Mocha's options that choose which tests run, with the ones that take the
// next word as their value. The command that re-runs one test brings its own
// filter, and Mocha refuses a --grep of a config file next to the --fgrep of
// that command, and a configured invert turns the command's filter around.
const FILTER_OPTIONS = ["grep", "g", "fgrep", "f", "invert", "i"];
const FILTER_WITH_VALUE = ["grep", "g", "fgrep", "f"];

// Whether the project's config files, package.json or MOCHA_OPTIONS set grep
// and invert, apart from the filter of the command line, which the command
// that re-runs one test leaves out. A configured fgrep needs no answer: the
// command's own --fgrep replaces it.
function configFilter(loader, argv) {
  try {
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
      const m = /^--?([^=]+)(=.*)?$/.exec(argv[i]);
      if (m && FILTER_OPTIONS.indexOf(m[1]) !== -1) {
        if (m[2] === undefined && FILTER_WITH_VALUE.indexOf(m[1]) !== -1) i++;
        continue;
      }
      rest.push(argv[i]);
    }
    const opts = loader.loadOptions(rest);
    return { grep: !!opts.grep, invert: !!opts.invert };
  } catch {
    return { grep: false, invert: false };
  }
}

// In parallel mode the files are loaded in worker processes, so the reporter
// never sees a test a worker's .only excluded, and never sees a test before it
// has run.
function isParallel(runner) {
  return (
    !!runner.constructor && runner.constructor.name === "ParallelBufferedRunner"
  );
}

// What process.getActiveResourcesInfo() calls the handle behind a stream.
const STREAM_HANDLES = {
  Pipe: "PipeWrap",
  TTY: "TTYWrap",
  TCP: "TCPSocketWrap",
};

// The resources that keep the process alive now, by type, without the two
// streams that carry stdout and stderr, which Mocha itself holds open. It is
// undefined when this Node cannot list them.
function openResources() {
  try {
    if (typeof process.getActiveResourcesInfo !== "function") return undefined;
    // Touching the streams creates them, so they are in the list and go out
    // of it, whether Mocha has used them yet or not.
    const streams = [process.stdout, process.stderr];
    const list = process.getActiveResourcesInfo().map(String);
    for (const stream of streams) {
      const handle = stream && stream._handle;
      const kind =
        handle && handle.constructor && STREAM_HANDLES[handle.constructor.name];
      const at = kind ? list.indexOf(kind) : -1;
      if (at !== -1) list.splice(at, 1);
    }
    return list.slice(0, 200).map((name) => name.slice(0, 40));
  } catch {
    return undefined;
  }
}

// The host stops the container when the process is still alive for its grace
// period (the limit exitGraceMs) after it saw this line. The line is a token
// that only this run knows, so that the project's own output cannot end the
// run early.
function announceEnd() {
  if (endMarker === "") return;
  try {
    fs.writeSync(2, endMarker + "\n");
  } catch {
    try {
      // A mocked file system refuses the write above; the stream may not.
      process.stderr.write(endMarker + "\n");
    } catch {
      // The grace period is a safeguard and must not turn into a test failure.
    }
  }
}

// hookTypeOf turns the title of a hook, `"before each" hook: name`, into its
// type, `before each`: the title without a leading quote and without what
// follows the first `" hook` that has no line break after it. That is what
// title.replace(/^"|" hook.*$/g, "") did, where `.` does not match a line
// terminator and `$` is the end of the title: a title with a line break after
// its last `" hook` keeps everything. The regular expression is quadratic on a
// title of many `" hook` and a line break, because each one scans to the line
// break and fails there. So the position of the last line terminator is found
// once, and the search for `" hook` starts where no terminator can follow it.
function hookTypeOf(title) {
  const text = String(title);
  const unquoted = text[0] === '"' ? text.slice(1) : text;
  let lastBreak = -1;
  for (const terminator of ["\n", "\r", "\u2028", "\u2029"]) {
    lastBreak = Math.max(lastBreak, unquoted.lastIndexOf(terminator));
  }
  // `" hook` holds no line terminator, so a match with none after it starts
  // after the last one.
  const at = unquoted.indexOf('" hook', lastBreak + 1);
  return at === -1 ? unquoted : unquoted.slice(0, at);
}

// exitWhenStuck starts the timer that ends a process that does not exit after
// the run. The timer is not ref'd: a process that exits by itself does not
// wait for it.
function exitWhenStuck(runner) {
  try {
    const timer = realSetTimeout(() => {
      const resources = openResources();
      emit(
        () =>
          resources ? { ev: "forced_exit", resources } : { ev: "forced_exit" },
        () => ({ ev: "forced_exit" }),
        true,
      );
      try {
        flush();
      } catch {
        // The exit handler tries again.
      }
      // What Mocha itself exits with: the number of failed tests, at most 255.
      const failures = Number(runner.failures);
      realExit(failures > 0 ? Math.min(failures, 255) : undefined);
    }, exitAfterMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  } catch {
    // The host's stop remains.
  }
}

function JspfReporter(runner) {
  const ids = new WeakMap();
  let seq = 0;

  // A retried test runs again as a clone that points back to the original.
  function idOf(test) {
    const own = ids.get(test);
    if (own !== undefined) return own;
    return typeof test.retriedTest === "function" && test.retriedTest()
      ? ids.get(test.retriedTest())
      : undefined;
  }

  // What stays of a test whose details cannot be read: its ID, its outcome and
  // whatever of its names can still be read.
  function lostTest(ev, test, outcome) {
    const minimal = {
      ev,
      id: safe(() => idOf(test), undefined),
      duration: 0,
      file: safe(() => fileOf(test), ""),
      title: safe(() => cap(test.title), ""),
      fullTitle: safe(() => cap(fullTitleOf(test)), ""),
      suitePath: [],
    };
    if (outcome !== undefined) minimal.outcome = outcome;
    minimal.err =
      outcome === "failed" || ev === "retry" ? lostError("failure") : null;
    return minimal;
  }

  const settings = projectSettings();
  if (settings !== undefined) {
    emit(() => ({
      ev: "config",
      bail: settings.bail,
      dryRun: settings.dryRun,
      grep: settings.grep,
      invert: settings.invert,
    }));
  }
  if (isParallel(runner)) emit(() => ({ ev: "partial", reason: "parallel" }));

  // Mocha builds this reporter after it loaded the test files and before it
  // drops the tests a .only excludes, so the tree still holds every test.
  (function announce(suite) {
    (suite.tests || []).forEach((test) => {
      const id = ++seq;
      ids.set(test, id);
      emit(
        () =>
          Object.assign(
            { ev: "found", id, focused: isFocused(test) },
            describe(test),
          ),
        () => ({
          ev: "found",
          id,
          focused: false,
          file: safe(() => fileOf(test), ""),
          title: safe(() => cap(test.title), ""),
          fullTitle: "",
          suitePath: [],
        }),
      );
    });
    (suite.suites || []).forEach(announce);
  })(runner.suite);

  function result(outcome, test, err) {
    emit(
      () =>
        Object.assign(
          {
            ev: "result",
            id: idOf(test),
            outcome,
            duration: Math.round(test.duration || 0),
            err: serializeError(err),
          },
          describe(test),
        ),
      () => lostTest("result", test, outcome),
    );
  }

  // A handler that throws would take Mocha's runner with it, so none does.
  function guarded(handler) {
    return (first, second) => {
      try {
        handler(first, second);
      } catch {
        // The event is lost; the reader finds the gap.
      }
    };
  }

  runner.on(
    "pass",
    guarded((test) => result("passed", test)),
  );
  runner.on(
    "pending",
    guarded((test) => result("skipped", test)),
  );
  runner.on(
    "retry",
    guarded((test, err) => {
      emit(
        () =>
          Object.assign(
            {
              ev: "retry",
              id: idOf(test),
              duration: Math.round(test.duration || 0),
              err: serializeError(err),
            },
            describe(test),
          ),
        () => lostTest("retry", test, undefined),
      );
    }),
  );
  runner.on(
    "fail",
    guarded((runnable, err) => {
      if (runnable.type === "hook") {
        const parent = runnable.parent;
        emit(
          () => ({
            ev: "hook_fail",
            title: cap(runnable.title),
            hookType: cap(hookTypeOf(runnable.originalTitle || runnable.title)),
            scope: cap(
              parent && parent.root
                ? "{root}"
                : parent
                  ? parent.fullTitle()
                  : "",
            ),
            scopePath: titlesOf(parent).map(cap),
            file: fileOf(runnable),
            err: serializeError(err),
          }),
          () => ({
            ev: "hook_fail",
            title: safe(() => cap(runnable.title), ""),
            hookType: "",
            scope: "",
            scopePath: [],
            file: safe(() => fileOf(runnable), ""),
            err: lostError("hook failure"),
          }),
        );
        return;
      }
      result("failed", runnable, err);
    }),
  );
  // The resources are listed here, before Mocha's own exit, which would take
  // them with it. Then the host is told that all results are written: from
  // now on the process has a grace period to exit.
  runner.once("end", () => {
    const resources = openResources();
    emit(
      () => (resources ? { ev: "end", resources } : { ev: "end" }),
      () => ({ ev: "end" }),
      true,
    );
    announceEnd();
    exitWhenStuck(runner);
  });
}

module.exports = JspfReporter;
