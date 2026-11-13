// Helper seam: which events `node --test` forwards from the file processes
// (spec 17, ticket 05; finding T2). The reporter's stop of a process that does
// not exit relies on them, so this test records them for the four situations
// that matter: a passing file, a file with a slow test, a file that fails to
// load and a file that keeps a server open.
//
// What is recorded here holds on every Node major the fast tests run on, and
// each line states what the reporter takes from it:
//
//   - Every test file is announced at file level (nesting 0, line 1, column 1,
//     the file's own path as its name) before it runs a test. The reporter
//     knows from this which files exist, so a file that has announced no test
//     yet, because its import is slow, blocks the stop.
//   - Every test below file level is announced (test:enqueue) and ends with
//     test:complete or with test:pass or test:fail.
//   - The file-level end of a file (pass, fail or complete) arrives only when
//     its process has ended. A file that keeps a server open never gets it,
//     which is how the reporter knows its process is still alive.
//   - A file that does not load gets its failure at file level and announces
//     no test.
//
// Node 26 also forwards test:complete, which is not held back behind a file
// that is still running, while test:pass and test:fail of the files after it
// are. The reporter takes a result from whichever of the two arrives first.
// A Node 22 or 24 that forwards fewer events needs a run in a Docker image of
// that major, which these tests cannot make; the reporter falls back to
// test:start, test:pass and test:fail alone.
import assert from "node:assert/strict";
import { test } from "node:test";

import { startNodeTest, type Watched } from "./node_test_run.testutil.ts";

// The recorder writes one line per event to the file JSPF_EVENTS names. It is
// no part of the tool.
const recorder = `
const fs = require("fs");
module.exports = async function* (source) {
  const out = process.env.JSPF_EVENTS;
  for await (const e of source) {
    const d = e.data || {};
    if (e.type === "test:stdout" || e.type === "test:stderr") continue;
    fs.appendFileSync(out, JSON.stringify({
      type: e.type, nesting: d.nesting, name: d.name, file: d.file,
      line: d.line, column: d.column,
      type2: d.details && d.details.type,
    }) + "\\n");
  }
  fs.appendFileSync(out, JSON.stringify({ type: "END-OF-STREAM" }) + "\\n");
};
`;

const files: Record<string, string> = {
  // The file that keeps a server open sorts first, so that the files after it
  // are the ones whose ordered events are held back.
  "test/a-handle.test.js": `
const { test } = require("node:test");
require("node:http").createServer(() => {}).listen(0);
test("serves", () => {});
`,
  "test/b-pass.test.js": `
const { test, describe, it } = require("node:test");
test("adds", () => {});
describe("outer", () => { it("inner", () => {}); });
`,
  "test/c-slow.test.js": `
const { test } = require("node:test");
test("slow", async () => { await new Promise((r) => setTimeout(r, 700)); });
`,
  "test/d-broken.test.js": `const x = ;\n`,
};

interface Seen {
  type: string;
  nesting?: number;
  name?: string;
  file?: string;
  line?: number;
  column?: number;
}

function seen(w: Watched): Seen[] {
  return w.lines() as unknown as Seen[];
}

const isFileLevel = (e: Seen, file: string): boolean =>
  e.nesting === 0 &&
  e.line === 1 &&
  e.column === 1 &&
  e.file !== undefined &&
  e.file.endsWith(file) &&
  e.name !== undefined &&
  e.name.endsWith(file);

const finished = new Set(["test:pass", "test:fail", "test:complete"]);

test("node --test forwards the announcements and ends the reporter needs from every file process", async (t) => {
  const w = startNodeTest(t, files, { reporter: recorder });
  // Everything arrives within a second or two; the file that keeps a server
  // open never ends, so the recorder's stream does not either.
  const done = await w.waitFor(
    () =>
      seen(w).some((e) => e.type === "test:complete" && e.name === "slow") &&
      seen(w).some(
        (e) => isFileLevel(e, "c-slow.test.js") && finished.has(e.type),
      ),
    60_000,
  );
  assert.notEqual(done, null, "the files did not finish: " + w.stderr());
  // Let events that are still on their way arrive.
  await new Promise((r) => setTimeout(r, 500));
  const all = seen(w);

  // Every file is announced at file level, before any test of it.
  for (const f of [
    "a-handle.test.js",
    "b-pass.test.js",
    "c-slow.test.js",
    "d-broken.test.js",
  ]) {
    const announced = all.findIndex(
      (e) => e.type === "test:enqueue" && isFileLevel(e, f),
    );
    assert.ok(announced >= 0, `${f} is announced at file level`);
    const firstOwn = all.findIndex(
      (e) =>
        e.file !== undefined &&
        e.file.endsWith(f) &&
        !isFileLevel(e, f) &&
        e.type === "test:enqueue",
    );
    assert.ok(
      firstOwn < 0 || announced < firstOwn,
      `${f} is announced before its first test`,
    );
  }

  // Every test below file level is announced and ends, in every file that
  // started its tests, and the ones of the files behind the hung one too.
  for (const [file, names] of [
    ["a-handle.test.js", ["serves"]],
    ["b-pass.test.js", ["adds", "outer", "inner"]],
    ["c-slow.test.js", ["slow"]],
  ] as const) {
    for (const name of names) {
      const mine = all.filter(
        (e) => e.name === name && e.file?.endsWith(file) === true,
      );
      assert.ok(
        mine.some((e) => e.type === "test:enqueue"),
        `${name} is announced`,
      );
      assert.ok(
        mine.some((e) => finished.has(e.type)),
        `${name} ends`,
      );
    }
  }

  // The file-level end of a file arrives only when its process has ended: it
  // arrives for the files that ended, and never for the one that keeps a
  // server open.
  for (const f of ["b-pass.test.js", "c-slow.test.js", "d-broken.test.js"]) {
    assert.ok(
      all.some((e) => isFileLevel(e, f) && finished.has(e.type)),
      `${f} has its file-level end`,
    );
  }
  assert.equal(
    all.some((e) => isFileLevel(e, "a-handle.test.js") && finished.has(e.type)),
    false,
    "the file with the open server has no file-level end",
  );
  assert.equal(
    all.some((e) => e.type === "END-OF-STREAM"),
    false,
    "the stream does not end while a file process lives",
  );

  // A file that does not load announces no test.
  assert.deepEqual(
    all.filter(
      (e) =>
        e.file?.endsWith("d-broken.test.js") === true &&
        !isFileLevel(e, "d-broken.test.js"),
    ),
    [],
  );
});
