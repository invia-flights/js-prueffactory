"use strict";

// js-prueffactory's node:test reporter. `node --test` loads it with
// --test-reporter, and it learns where to write from the JSPF_EVENTS
// environment variable, the same one the Mocha reporter reads. It reads
// JSPF_EVENTS and JSPF_END_MARKER, and the settings file next to it
// (reporter-settings.json), once, when it loads, and never again.
//
// It appends one JSON event per line and writes each line before it returns,
// so the results survive a crash or a timeout. A write that fails, as it does
// while the project's hooks mock the file system, does not lose the event: the
// line waits in a queue in memory (at most 16 MiB; an event that would grow it
// further is dropped), and the queue is written, in order, before every later
// event, before the end event and when the process exits. An event that cannot
// be turned into a line, because its error cannot be read, is replaced by a
// minimal event with the test's outcome and the note that its details were
// lost. The format is internal; the
// host (test_events.ts) is its only reader, and it is the format of the Mocha
// reporter (mocha-reporter.js). Events:
//
//   found      a test that starts, before it runs
//   result     the final outcome of one test: passed, failed, skipped, todo
//   hook_fail  a hook that threw, with its scope
//   file_fail  a test file whose process failed as a whole: it did not load,
//              or it stopped before it was finished
//   end        the run finished; `alive` lists the test files whose process
//              was still running when the reporter ended the run itself
//
// found and result events also say which test a subtest belongs to: outerTest
// is the full title of the outermost test around it, "" when only `describe`
// suites are (a name pattern cannot select a subtest, so the host runs that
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
// A test file that keeps a handle open, such as a server, keeps its process
// alive after its tests, and `node --test` waits for that process for ever, so
// the event stream would never end. The reporter therefore ends the run
// itself: when every test the runner announced has finished, no event came for
// the waiting time (30 seconds in a Run) and at least one test
// file's process is still running, it writes the end event, with the files
// that are still alive, and the end marker. The host stops the container after
// its own grace period. A test that is still running, and a test file that has
// announced no test yet, because its import is slow, are never cut: the stop
// waits for them and then for the waiting time again.
//
// The runner sends the events of a test file to its reporter in the order of
// the files, so the end of a test file behind one that is still running can
// arrive late or never. Where the runner also sends test:dequeue and
// test:complete, which come at once, the reporter takes the start and the
// result of a test from whichever event of the pair arrives first, so that a
// file behind the hung one keeps its results.
//
// It supports Node 22, 24 and 26: it uses only the events test:enqueue,
// test:dequeue, test:start, test:pass, test:fail, test:complete, test:stdout and
// test:stderr, and reads no field that the oldest of them lacks. The rule for
// the stop needs only test:enqueue and test:pass or test:fail, and the
// announcement of each file at file level; a runner that sends fewer events
// ends the run when its stream ends, as it did before.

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
// How long the run may be quiet, with every announced test finished and a test
// file's process still running, before the reporter ends it: the limit
// reporterQuietMs of the Run, which the tool writes into
// reporter-settings.json next to this file (the Mocha reporter reads the same
// file). A file that is missing, cannot be read or holds no positive whole
// number leaves the default, which is the limit's default. No environment
// variable changes it: a project can set one in its own test script.
const DEFAULT_QUIET_MS = 30000;
const idleMs = (function () {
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
  // the suites around it. The runner sends start, pass and fail in the order of
  // the tests, and tests of one file run one after the other, so events of
  // different files do not share a stack.
  const stacks = new Map();
  // Whether each of those is a test (true) or a suite: a name pattern can
  // address a test that has no test around it, and the host asks for it.
  const testAt = new Map();
  const kinds = new Map(); // keyOf -> 'test' | 'suite', from test:enqueue
  const stderrOf = new Map(); // absolute file -> the tail of its stderr

  // What the stop of a run needs to know. The runner holds back the start, pass
  // and fail of the files behind a file whose process is still running, but it
  // sends enqueue, dequeue and complete at once, so the stop is decided from
  // those, and complete keeps the results of the held-back tests.
  //
  // Per test file: whether its process is alive (the runner announced the file
  // and has not reported its end), how many tests it announced and how many of
  // them have not finished.
  const fileStates = new Map();
  // Per test, by keyOf, so that twins of one name and position count twice:
  // the announcements and ends, and how many of the paired events arrived
  // (complete, and pass or fail; the first of a pair counts).
  const counts = new Map();
  const finishes = new Map();
  // The names around each test as they were when it began to run, in the order
  // the file runs its tests: the held-back start events cannot give them.
  const liveStacks = new Map();
  const liveTestAt = new Map(); // the same for liveStacks: is each a test
  const liveInfos = new Map(); // keyOf -> infos of tests that began, in order
  // Tests that completed and whose pass or fail has not arrived, by arrival.
  // The results of these are written when the reporter ends the run itself.
  const unreported = new Map(); // id -> { data, passed, info, nth }
  const unreportedOf = new Map(); // keyOf -> ids, oldest first
  const completed = new Map(); // keyOf -> how many completed
  const startsSeen = new Map(); // keyOf -> how many start events arrived
  let nextId = 0;
  let lastEvent = Date.now();
  let timer = null;
  let ended = false;

  function stateOf(data) {
    const file = absolute(data.file);
    let state = fileStates.get(file);
    if (state === undefined) {
      state = { alive: false, over: false, announced: 0, pending: 0 };
      fileStates.set(file, state);
    }
    return state;
  }

  function count(map, key) {
    let value = map.get(key);
    if (value === undefined) {
      value = { announced: 0, finished: 0 };
      map.set(key, value);
    }
    return value;
  }

  // first says whether this event is the first of its pair, side 0 or 1: the
  // runner sends the end of a test twice, once at once and once in the order of
  // the tests, and only one of the two may count.
  function first(key, side) {
    let seen = finishes.get(key);
    if (seen === undefined) {
      seen = [0, 0];
      finishes.set(key, seen);
    }
    seen[side]++;
    return seen[side] > seen[1 - side];
  }

  function announce(data) {
    const state = stateOf(data);
    if (isFileTest(data)) {
      if (!state.over) state.alive = true;
      return;
    }
    const c = count(counts, keyOf(data));
    c.announced++;
    state.announced++;
    if (c.announced > c.finished) state.pending++;
  }

  function conclude(data) {
    const state = stateOf(data);
    if (isFileTest(data)) {
      state.alive = false;
      state.over = true;
      return;
    }
    const c = count(counts, keyOf(data));
    c.finished++;
    if (c.finished <= c.announced) state.pending--;
  }

  // aliveFiles are the test files whose process is running although every test
  // they announced has finished, or null while something is still going on:
  // a test that runs, a file that has announced no test, or no file at all
  // whose process is known to be alive.
  function aliveFiles() {
    const alive = [];
    for (const [file, state] of fileStates) {
      if (!state.alive) continue;
      if (state.announced === 0 || state.pending > 0) return null;
      alive.push(file);
    }
    return alive.length > 0 ? alive : null;
  }

  function pathIn(from, data) {
    const stack = from.get(absolute(data.file)) || [];
    return stack.slice(0, data.nesting || 0).filter((n) => n !== undefined);
  }

  // outerTestIn is the full title of the outermost test around the one of
  // data, or "" when only suites are around it. A kind that is not known
  // counts as a test: the host then runs the wider test, never none.
  function outerTestIn(from, tests, data) {
    const file = absolute(data.file);
    const stack = from.get(file) || [];
    const isTest = tests.get(file) || [];
    const nesting = data.nesting || 0;
    for (let i = 0; i < nesting; i++) {
      if (stack[i] !== undefined && isTest[i] === true) {
        return cap(stack.slice(0, i + 1).join(" "));
      }
    }
    return "";
  }

  function describeIn(from, tests, data) {
    const suitePath = pathIn(from, data);
    return {
      file: absolute(data.file),
      title: cap(data.name),
      fullTitle: cap(suitePath.concat(data.name).join(" ")),
      suitePath: suitePath.map(cap),
      outerTest: safe(() => outerTestIn(from, tests, data), ""),
    };
  }

  function describe(data) {
    return describeIn(stacks, testAt, data);
  }

  function push(map, key, value) {
    const list = map.get(key);
    if (list === undefined) map.set(key, [value]);
    else list.push(value);
  }

  function shift(map, key) {
    const list = map.get(key);
    if (list === undefined) return undefined;
    const value = list.shift();
    if (list.length === 0) map.delete(key);
    return value;
  }

  // began notes the names around a test that starts to run, from the order in
  // which the file runs its tests.
  function began(data) {
    if (isFileTest(data)) return;
    const file = absolute(data.file);
    if (!liveStacks.has(file)) liveStacks.set(file, []);
    const stack = liveStacks.get(file);
    if (!liveTestAt.has(file)) liveTestAt.set(file, []);
    const isTest = liveTestAt.get(file);
    stack.length = data.nesting || 0;
    isTest.length = data.nesting || 0;
    stack[data.nesting || 0] = data.name;
    isTest[data.nesting || 0] = kinds.get(keyOf(data)) !== "suite";
    const info = safe(() => describeIn(liveStacks, liveTestAt, data), null);
    if (info !== null) push(liveInfos, keyOf(data), info);
  }

  // done notes a test that completed. Its pass or fail may be held back behind
  // a file that is still running, so what it needs is kept until then.
  function done(data) {
    const key = keyOf(data);
    const info = shift(liveInfos, key);
    if (!first(key, 0)) return;
    conclude(data);
    const id = nextId++;
    const nth = (completed.get(key) || 0) + 1;
    completed.set(key, nth);
    unreported.set(id, {
      data,
      passed: Boolean(data.details && data.details.passed),
      info: info || null,
      nth,
    });
    push(unreportedOf, key, id);
  }

  // reported notes that the runner sent the pass or fail of a test in the
  // order of the tests, which makes what was kept for it unnecessary.
  function reported(data) {
    const key = keyOf(data);
    if (first(key, 1)) conclude(data);
    const id = shift(unreportedOf, key);
    if (id !== undefined) unreported.delete(id);
  }

  // flush writes the results of the tests whose pass or fail the runner is
  // still holding back, so that a file that keeps its process alive does not
  // cost the results of the files behind it.
  function flush() {
    for (const entry of unreported.values()) {
      const { data, passed, info, nth } = entry;
      if (
        !isFileTest(data) &&
        kinds.get(keyOf(data)) !== "suite" &&
        nth > (startsSeen.get(keyOf(data)) || 0)
      ) {
        found(data, info);
      }
      finish(data, passed, info);
    }
    unreported.clear();
    unreportedOf.clear();
  }

  // writeEnd writes the end event and tells the host that every result is
  // written. It does so once, and nothing follows it in the file.
  function writeEnd(alive) {
    if (ended) return;
    ended = true;
    emit(
      () =>
        alive
          ? { ev: "end", alive: alive.sort().slice(0, 100).map(cap) }
          : { ev: "end" },
      () => ({ ev: "end" }),
      true,
    );
    if (endMarker !== "") {
      // Tells the host that all results are written: from now on the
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

  // A quiet run is looked at when the waiting time since the last event is
  // over. The timer does not keep the process alive.
  function watch() {
    lastEvent = Date.now();
    if (timer !== null || ended) return;
    arm(idleMs);
  }

  function arm(ms) {
    timer = setTimeout(() => {
      timer = null;
      const left = lastEvent + idleMs - Date.now();
      if (left > 0) {
        arm(left);
        return;
      }
      const alive = safe(aliveFiles, null);
      // Nothing is re-armed when a test still runs: its end is an event.
      if (alive === null) return;
      safe(flush, undefined);
      writeEnd(alive);
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
  }

  function found(data, info) {
    emit(
      () => Object.assign({ ev: "found" }, info || describe(data)),
      () => ({
        ev: "found",
        file: safe(() => absolute(data.file), ""),
        title: safe(() => cap(data.name), ""),
        fullTitle: "",
        suitePath: [],
      }),
    );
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
    startsSeen.set(keyOf(data), (startsSeen.get(keyOf(data)) || 0) + 1);
    if (kinds.get(keyOf(data)) === "suite") return;
    found(data, null);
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

  function finish(data, passed, given) {
    const details = data.details || {};
    if (isFileTest(data)) {
      if (!passed) fileResult(data, details);
      return;
    }
    const failure = passed ? null : details.error;
    if (details.type === "suite") {
      if (failure && failure.failureType === "hookFailed") {
        hookFailure(
          data,
          failure,
          (given || describe(data)).suitePath.concat(data.name),
        );
      }
      return;
    }
    const info = given || describe(data);
    // The error is read inside the event, so that one that cannot be read
    // costs the details of one test and no more.
    const result = (outcome, errorOf) => {
      // A test that fails only because a subtest failed has no failure of its
      // own: the subtest carries it, and the host gives the test no Finding.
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
        watch();
        // Nothing follows the end event in the file.
        if (ended && !/^test:std(out|err)$/.test(event.type)) continue;
        switch (event.type) {
          case "test:enqueue":
            kinds.set(keyOf(data), data.type);
            announce(data);
            break;
          case "test:dequeue":
            began(data);
            break;
          case "test:start":
            start(data);
            break;
          case "test:complete":
            done(data);
            break;
          case "test:pass":
            reported(data);
            finish(data, true);
            break;
          case "test:fail":
            reported(data);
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
    if (timer !== null) clearTimeout(timer);
    writeEnd(null);
  }
}

module.exports = JspfReporter;
