// The reporters of the test runners write one JSON event per line into a
// file in a run volume and flush after every event, so what was recorded
// survives a timeout or a crash. This module reads that event file (Go:
// test_events.go). The format is internal and not part of the Report
// contract. Its lines are:
//
//	config     what the project's own configuration sets that the run overrides
//	found      a test the runner knows about before it runs anything
//	partial    the runner did not announce every test, with the reason
//	result     the final outcome of one test
//	retry      a failed attempt of a test that is tried again
//	hook_fail  a hook that threw, with its scope
//	file_fail  a test file whose process failed as a whole (node:test)
//	end        the run finished
//
// Nothing here knows which runner wrote the events, so the node:test
// reporter can feed the same model.
import { trimSpace } from "../gocompat/strings.ts";
import { type GoSlice, type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import {
  type TestAttempt,
  TestFailed,
  type TestOutcome,
} from "../resultset/types.ts";

/** TestErr is the error of a failed test or hook. */
export interface TestErr {
  name: string;
  message: string;
  stack: string;
  expected: string | null;
  actual: string | null;
}

/** newTestErr is an empty error (Go's &testErr{}). */
export function newTestErr(): TestErr {
  return { name: "", message: "", stack: "", expected: null, actual: null };
}

/**
 * errText is the error as one line a person can read: its message, or its
 * name when it has no message. "" for no error.
 */
export function errText(e: TestErr | null): string {
  if (e === null) {
    return "";
  }
  const m = trimSpace(e.message);
  return m !== "" ? m : e.name;
}

/** orEmpty is the error, or an empty one. */
export function orEmpty(e: TestErr | null): TestErr {
  return e ?? newTestErr();
}

/** errorText is the error's text for a test attempt, null without an error. */
export function errorText(e: TestErr | null): string | null {
  return e === null ? null : errText(e);
}

/** TestRecord is one test the runner found. */
export interface TestRecord {
  file: string;
  title: string;
  fullTitle: string;
  suitePath: string[];
  /** focused is true for a test marked with .only. */
  focused: boolean;
  /**
   * outerTest is the full title of the outermost test that has this one as
   * a subtest (node:test), or "" for a test that has no test around it,
   * which a `describe` block does not count as.
   */
  outerTest: string;
  /**
   * subtestsFailed is true for a test that failed only because a subtest of
   * it failed (node:test): it has no failure of its own.
   */
  subtestsFailed: boolean;
  /**
   * homonyms counts the tests of this file with this full title, this one
   * included, and outerHomonyms those with the full title of its outerTest.
   * A name cannot tell tests with one name apart. Both are 1 for a record
   * that nothing counted.
   */
  homonyms: number;
  outerHomonyms: number;
  /** outcome is "" until the test has a result. */
  outcome: TestOutcome | "";
  durationMS: number;
  err: TestErr | null;
  /** attempts are the failed tries before the final one. */
  attempts: TestAttempt[];
  /** neverRunReason is filled for a test without a result. */
  neverRunReason: string;
  /**
   * neverRunHook is the title of the failed hook that kept the test from
   * running. It is set only when the events show such a hook.
   */
  neverRunHook?: string;
  /**
   * hookFinding is the index of the hook failure that kept the test from
   * running, or -1.
   */
  hookFinding: number;
}

function newTestRecord(fields: Partial<TestRecord>): TestRecord {
  return {
    file: "",
    title: "",
    fullTitle: "",
    suitePath: [],
    focused: false,
    outerTest: "",
    subtestsFailed: false,
    homonyms: 1,
    outerHomonyms: 1,
    outcome: "",
    durationMS: 0,
    err: null,
    attempts: [],
    neverRunReason: "",
    hookFinding: -1,
    ...fields,
  };
}

/** HookFailure is a hook that failed, with its scope. */
export interface HookFailure {
  title: string;
  type: string;
  scope: string;
  scopePath: string[];
  file: string;
  err: TestErr;
}

/**
 * FileFailure is a test file that failed as a whole: it did not load, or its
 * process stopped before it was finished. Only runners that run every file
 * in its own process report this (event file_fail).
 */
export interface FileFailure {
  file: string;
  err: TestErr;
  /** text is what the file's process printed to stderr. */
  text: string;
}

/** SuiteEvents is what an event file says happened. */
export class SuiteEvents {
  /**
   * started is true when the file holds any event, so the runner got as far
   * as loading the project's test files.
   */
  started = false;
  /** ended is true when the run wrote its end event. */
  ended = false;
  tests: TestRecord[] = [];
  hooks: HookFailure[] = [];
  /**
   * projectBail is true when the project's own configuration sets bail,
   * which the run switches off.
   */
  projectBail = false;
  /**
   * projectDryRun is true when the project's own configuration sets Mocha's
   * dry-run, which the run switches off.
   */
  projectDryRun = false;
  /**
   * projectGrep and projectInvert are true when a Mocha config file (or
   * MOCHA_OPTIONS) sets grep or invert, apart from the command line. The
   * command that re-runs one test has to override them: Mocha refuses a
   * configured grep next to the --fgrep of that command, and a configured
   * invert turns its filter around.
   */
  projectGrep = false;
  projectInvert = false;
  /**
   * partial says why the reporter could not announce every test, such as
   * "parallel", or is empty. Counts of found, never-run and focused tests
   * are lower bounds then.
   */
  partial = "";
  files: FileFailure[] = [];
  /**
   * resources are the resources still open when the run ended, as the end
   * event listed them (Mocha only). resourcesKnown is false when the event
   * carries no list.
   */
  resources: string[] = [];
  resourcesKnown = false;
  /**
   * aliveFiles are the test files whose process was still running when the
   * runner's reporter ended the run itself, as the end event listed them
   * (node:test only). It is empty when the run ended by itself.
   */
  aliveFiles: string[] = [];
  /**
   * forcedExit is true when the reporter ended the process itself because it
   * did not exit after its end event (event forced_exit, Mocha only). The
   * resources of that event, when it lists them, replace the ones of the end
   * event: they are what kept the process alive until then.
   */
  forcedExit = false;
  /**
   * raw is the start of the event file as it was (the first 1 MiB), kept
   * only when it holds no event line at all (started is false): the content
   * a reader needs to see why, such as plain text or one line that was cut
   * off. It is empty otherwise.
   */
  raw: Uint8Array = new Uint8Array(0);
  /**
   * skippedLines counts the lines over lineLimit, which were not read, and
   * unreadBytes the bytes of the file beyond fileLimit. A gap in the events
   * is no sign that tests did not run (see incomplete).
   */
  skippedLines = 0;
  unreadBytes = 0;
  /** lineLimit and fileLimit are the limits this reading applied, in bytes. */
  lineLimit = maxEventLine;
  fileLimit = maxEventFile;

  /**
   * incomplete is true when part of the file was not read. A test without a
   * result is then a test whose result may be in the gap, and the run
   * stopping before its end event may be the same gap.
   */
  get incomplete(): boolean {
    return this.skippedLines > 0 || this.unreadBytes > 0;
  }

  /**
   * find returns the test a result or retry line belongs to: the one
   * announced under its ID, else the first announced test of that file and
   * title that has no result yet, else a new one, because a parallel run
   * announces nothing.
   */
  find(byID: Map<bigint, TestRecord>, l: EventLine): TestRecord {
    if (l.id !== null) {
      const t = byID.get(l.id);
      if (t !== undefined) {
        return t;
      }
    }
    for (const t of this.tests) {
      if (
        t.outcome === "" &&
        t.file === l.file &&
        t.fullTitle === l.fullTitle
      ) {
        return t;
      }
    }
    const t = newTestRecord({
      file: l.file,
      title: l.title,
      fullTitle: l.fullTitle,
      suitePath: l.suitePath,
    });
    this.tests.push(t);
    return t;
  }

  /** testsOf counts the tests found in a file. */
  testsOf(file: string): number {
    return this.tests.filter((t) => t.file === file).length;
  }

  /**
   * loadedFiles lists the files the runner loaded, as far as its reporter
   * saw them: the files that hold the tests it announced, the hooks that
   * failed and the test files whose process failed. Each file once, in the
   * order seen (Go: test_files_probe.go).
   */
  loadedFiles(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (f: string): void => {
      if (f !== "" && !seen.has(f)) {
        seen.add(f);
        out.push(f);
      }
    };
    for (const t of this.tests) add(t.file);
    for (const h of this.hooks) add(h.file);
    for (const f of this.files) add(f.file);
    return out;
  }
}

/** EventLine is one decoded line of the event file. */
export interface EventLine {
  ev: string;
  id: bigint | null;
  file: string;
  title: string;
  fullTitle: string;
  suitePath: string[];
  focused: boolean;
  outerTest: string;
  subtestsFailed: boolean;
  outcome: string;
  duration: number;
  err: TestErr | null;
  hookType: string;
  scope: string;
  scopePath: string[];
  bail: boolean;
  dryRun: boolean;
  grep: boolean;
  invert: boolean;
  reason: string;
  text: string;
  resources: string[] | null;
  alive: string[] | null;
}

const strings: Schema = {
  kind: "slice",
  type: "[]string",
  elem: { kind: "string" },
};

const testErrSchema: Schema = {
  kind: "struct",
  type: "checks.testErr",
  fields: [
    { name: "name", schema: { kind: "string" } },
    { name: "message", schema: { kind: "string" } },
    { name: "stack", schema: { kind: "string" } },
    { name: "expected", schema: { kind: "pointer", elem: { kind: "string" } } },
    { name: "actual", schema: { kind: "pointer", elem: { kind: "string" } } },
  ],
};

const eventLineSchema: Schema = {
  kind: "struct",
  type: "checks.eventLine",
  fields: [
    { name: "ev", schema: { kind: "string" } },
    { name: "id", schema: { kind: "pointer", elem: { kind: "int" } } },
    { name: "file", schema: { kind: "string" } },
    { name: "title", schema: { kind: "string" } },
    { name: "fullTitle", schema: { kind: "string" } },
    { name: "suitePath", schema: strings },
    { name: "focused", schema: { kind: "bool" } },
    { name: "outerTest", schema: { kind: "string" } },
    { name: "subtestsFailed", schema: { kind: "bool" } },
    { name: "outcome", schema: { kind: "string" } },
    { name: "duration", schema: { kind: "float64" } },
    { name: "err", schema: { kind: "pointer", elem: testErrSchema } },
    { name: "hookType", schema: { kind: "string" } },
    { name: "scope", schema: { kind: "string" } },
    { name: "scopePath", schema: strings },
    { name: "bail", schema: { kind: "bool" } },
    { name: "dryRun", schema: { kind: "bool" } },
    { name: "grep", schema: { kind: "bool" } },
    { name: "invert", schema: { kind: "bool" } },
    { name: "reason", schema: { kind: "string" } },
    { name: "text", schema: { kind: "string" } },
    { name: "resources", schema: { kind: "pointer", elem: strings } },
    { name: "alive", schema: { kind: "pointer", elem: strings } },
  ],
};

const items = (s: unknown): string[] =>
  s === null ? [] : ((s as GoSlice).items() as string[]);

/** decodeLine decodes one line, or returns null where Go's Unmarshal failed. */
function decodeLine(line: Uint8Array): EventLine | null {
  let v: Record<string, unknown>;
  try {
    v = unmarshal(line, eventLineSchema) as Record<string, unknown>;
  } catch {
    return null;
  }
  return {
    ev: v.ev as string,
    id: v.id as bigint | null,
    file: v.file as string,
    title: v.title as string,
    fullTitle: v.fullTitle as string,
    suitePath: items(v.suitePath),
    focused: v.focused as boolean,
    outerTest: v.outerTest as string,
    subtestsFailed: v.subtestsFailed as boolean,
    outcome: v.outcome as string,
    duration: v.duration as number,
    err: v.err as TestErr | null,
    hookType: v.hookType as string,
    scope: v.scope as string,
    scopePath: items(v.scopePath),
    bail: v.bail as boolean,
    dryRun: v.dryRun as boolean,
    grep: v.grep as boolean,
    invert: v.invert as boolean,
    reason: v.reason as string,
    text: v.text as string,
    resources: v.resources === null ? null : items(v.resources),
    alive: v.alive === null ? null : items(v.alive),
  };
}

/**
 * durationMS is Go's int64(f) of a float64 in milliseconds: the fraction is
 * dropped, and a value out of range saturates (as Go does on arm64).
 */
function durationMS(f: number): number {
  if (Number.isNaN(f)) {
    return 0;
  }
  const max = 2 ** 63;
  if (f >= max) return Number.MAX_SAFE_INTEGER;
  if (f <= -max) return Number.MIN_SAFE_INTEGER;
  return Math.trunc(f);
}

/** maxEventFile is the most of an event file the tool reads. */
export const maxEventFile = 256 << 20;

/** maxEventLine is the longest line of an event file the tool reads. */
export const maxEventLine = 1 << 20;

/** maxRawKept is how much of an event file without an event line is kept. */
const maxRawKept = 1 << 20;

/** isSpace says whether a byte is whitespace to a JSON reader. */
function isSpace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/** EventLimits are the limits of one reading of an event file, in bytes. */
export interface EventLimits {
  file: number;
  line: number;
}

/**
 * EventReader reads an event file as a stream: chunks go in through write,
 * and one pass splits them into lines as Go's bufio.Scanner with ScanLines
 * does (at "\n", a "\r" before it dropped, the last line without its "\n"
 * too), so no more than one line is held at a time. A line over the line
 * limit is skipped and counted. The file is read up to the file limit; what
 * lies beyond is counted as bytes not read. A line that is not complete
 * JSON, such as the last one of a process that died while writing, is
 * skipped without a count, as it always was.
 */
export class EventReader {
  readonly #ev = new SuiteEvents();
  readonly #byID = new Map<bigint, TestRecord>();
  readonly #limits: EventLimits;
  /** #pending holds the start of the line that is not complete yet. */
  #pending: Buffer[] = [];
  #pendingLength = 0;
  /** #skipping is true inside a line over the limit, whose rest is dropped. */
  #skipping = false;
  /** #read counts the bytes taken in, #dropped the bytes offered beyond the file limit. */
  #read = 0;
  #dropped = 0;
  #raw: Buffer[] = [];
  #rawLength = 0;

  constructor(limits: Partial<EventLimits> = {}) {
    this.#limits = {
      file: limits.file ?? maxEventFile,
      line: limits.line ?? maxEventLine,
    };
    this.#ev.fileLimit = this.#limits.file;
    this.#ev.lineLimit = this.#limits.line;
  }

  /**
   * write takes the next bytes of the file. It returns false once the file
   * limit is reached: the caller can stop sending.
   */
  write(chunk: Uint8Array): boolean {
    let data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
    const room = this.#limits.file - this.#read;
    if (data.length > room) {
      this.#dropped += data.length - room;
      data = data.subarray(0, room);
    }
    this.#read += data.length;
    this.#keepRaw(data);
    let pos = 0;
    while (pos < data.length) {
      const nl = data.indexOf(0x0a, pos);
      if (nl < 0) {
        this.#partial(data.subarray(pos));
        break;
      }
      this.#end(data.subarray(pos, nl));
      pos = nl + 1;
    }
    return this.#read < this.#limits.file;
  }

  /**
   * finish ends the reading. size is the size of the file as the source
   * announced it, or null when it is not known: what was offered beyond the
   * file limit is then the bytes not read.
   */
  finish(size: number | null): SuiteEvents {
    const ev = this.#ev;
    const total = size ?? this.#read + this.#dropped;
    ev.unreadBytes = Math.max(0, total - this.#read);
    // A line cut off by the file limit is not a line the file has.
    if (ev.unreadBytes === 0 && !this.#skipping && this.#pendingLength > 0) {
      this.#line(Buffer.concat(this.#pending, this.#pendingLength));
    }
    this.#pending = [];
    this.#pendingLength = 0;
    if (!ev.started) {
      ev.raw = Buffer.concat(this.#raw, this.#rawLength);
    }
    this.#raw = [];
    countHomonyms(ev.tests);
    return ev;
  }

  #keepRaw(data: Buffer): void {
    if (this.#ev.started || this.#rawLength >= maxRawKept) {
      return;
    }
    const part = data.subarray(0, maxRawKept - this.#rawLength);
    this.#raw.push(Buffer.from(part));
    this.#rawLength += part.length;
  }

  /** #partial takes bytes of a line whose end is not in the chunk. */
  #partial(bytes: Buffer): void {
    if (this.#skipping) {
      return;
    }
    this.#pending.push(Buffer.from(bytes));
    this.#pendingLength += bytes.length;
    if (this.#pendingLength > this.#limits.line) {
      this.#ev.skippedLines++;
      this.#skipping = true;
      this.#pending = [];
      this.#pendingLength = 0;
    }
  }

  /** #end takes the last bytes of a line, the one before its "\n". */
  #end(bytes: Buffer): void {
    if (this.#skipping) {
      this.#skipping = false;
      return;
    }
    if (this.#pendingLength === 0) {
      this.#line(bytes);
      return;
    }
    this.#pending.push(bytes);
    this.#pendingLength += bytes.length;
    const whole = Buffer.concat(this.#pending, this.#pendingLength);
    this.#pending = [];
    this.#pendingLength = 0;
    this.#line(whole);
  }

  #line(raw: Buffer): void {
    if (raw.length > this.#limits.line) {
      this.#ev.skippedLines++;
      return;
    }
    const ev = this.#ev;
    let end = raw.length;
    if (end > 0 && raw[end - 1] === 0x0d) {
      end--;
    }
    // Only a JSON object can be an event, and a line of another shape is
    // skipped without the cost of a failed decode.
    let first = 0;
    while (first < end && isSpace(raw[first] ?? 0)) {
      first++;
    }
    if (raw[first] !== 0x7b) {
      return;
    }
    const l = decodeLine(raw.subarray(first, end));
    if (l === null || l.ev === "") {
      return;
    }
    const byID = this.#byID;
    ev.started = true;
    switch (l.ev) {
      case "config":
        ev.projectBail = l.bail;
        ev.projectDryRun = l.dryRun;
        ev.projectGrep = l.grep;
        ev.projectInvert = l.invert;
        break;
      case "partial":
        ev.partial = l.reason;
        break;
      case "found": {
        const t = newTestRecord({
          file: l.file,
          title: l.title,
          fullTitle: l.fullTitle,
          suitePath: l.suitePath,
          focused: l.focused,
          outerTest: l.outerTest,
        });
        ev.tests.push(t);
        if (l.id !== null) {
          byID.set(l.id, t);
        }
        break;
      }
      case "result":
      case "retry": {
        const t = ev.find(byID, l);
        if (l.ev === "retry") {
          t.attempts.push({
            outcome: TestFailed,
            duration_ms: durationMS(l.duration),
            error: errorText(l.err),
          });
          break;
        }
        t.outcome = l.outcome as TestOutcome;
        t.durationMS = durationMS(l.duration);
        t.err = l.err;
        t.subtestsFailed = l.subtestsFailed;
        break;
      }
      case "hook_fail":
        ev.hooks.push({
          title: l.title,
          type: l.hookType,
          scope: l.scope,
          scopePath: l.scopePath,
          file: l.file,
          err: orEmpty(l.err),
        });
        break;
      case "file_fail":
        ev.files.push({ file: l.file, err: orEmpty(l.err), text: l.text });
        break;
      case "end":
        ev.ended = true;
        if (l.resources !== null) {
          ev.resources = l.resources;
          ev.resourcesKnown = true;
        }
        if (l.alive !== null) {
          ev.aliveFiles = l.alive;
        }
        break;
      case "forced_exit":
        ev.forcedExit = true;
        if (l.resources !== null) {
          ev.resources = l.resources;
          ev.resourcesKnown = true;
        }
        break;
    }
  }
}

/**
 * countHomonyms sets how many tests of a file have the full title of each
 * test and of the test around it.
 */
function countHomonyms(tests: readonly TestRecord[]): void {
  const count = new Map<string, number>();
  const key = (file: string, title: string): string => `${file}\x00${title}`;
  for (const t of tests) {
    const k = key(t.file, t.fullTitle);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  for (const t of tests) {
    t.homonyms = count.get(key(t.file, t.fullTitle)) ?? 1;
    t.outerHomonyms =
      t.outerTest === "" ? 1 : (count.get(key(t.file, t.outerTest)) ?? 1);
  }
}

/**
 * parseTestEvents reads an event file that is in memory, with the limits of a
 * stream.
 */
export function parseTestEvents(data: Uint8Array | null): SuiteEvents {
  const reader = new EventReader();
  if (data !== null) {
    reader.write(data);
  }
  return reader.finish(null);
}
