// Helper seam (spec 17, ticket 05; finding T2): a node:test file that keeps a
// server open holds `node --test` for ever, because the runner waits for the
// file's process, and the reporter's end never came. The reporter now ends the
// run itself when every test it knows has finished and no event came for the
// waiting time (the limit reporterQuietMs, which the Run writes into the
// reporter's settings file: 30 seconds in a Run, a short time here):
// it writes the end event and the end marker, and the host stops the
// container. The real reader (parseTestEvents) reads what it wrote.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { marker, startNodeTest } from "./node_test_run.testutil.ts";

// The file that keeps a server open sorts first, so that the files after it
// are the ones whose ordered events the runner holds back.
const handle = `
const { test } = require("node:test");
require("node:http").createServer(() => {}).listen(0);
test("serves", () => { ${touch("served")} });
`;

// touch is code of a project's test file that leaves a sign in the project's
// folder, so that a test knows where the run is without the reporter's help.
function touch(name: string): string {
  return `require("node:fs").writeFileSync(require("node:path").join(__dirname, "..", ${JSON.stringify(name)}), "");`;
}

const idle = 800;
const settings = JSON.stringify({ reporterQuietMs: idle });

// The limit of a wait for a stop that must come: a multiple of the time it
// takes, because other tests run at the same time.
const limit = 30_000;

function resultOf(
  lines: Record<string, unknown>[],
  title: string,
): Record<string, unknown> | undefined {
  return lines.find((l) => l.ev === "result" && l.title === title);
}

describe("the reporter's stop of node --test", { concurrency: 4 }, () => {
  test("a file that keeps a server open does not hold the end back, and every result is kept", async (t) => {
    const w = startNodeTest(
      t,
      {
        "test/a-handle.test.js": handle,
        "test/b-pass.test.js": `
const { test, describe, it } = require("node:test");
test("adds", () => {});
test("fails", () => { throw new Error("boom"); });
describe("outer", () => { it("inner", () => {}); });
`,
      },
      { settings },
    );

    const took = await w.waitFor(w.markerSeen, limit);

    assert.notEqual(took, null, "the reporter never announced the end");
    const ev = w.events();
    assert.equal(ev.ended, true);
    assert.equal(
      w.child.exitCode,
      null,
      "node --test is still waiting for the file process",
    );
    const byTitle = new Map(ev.tests.map((x) => [x.title, x]));
    assert.equal(byTitle.get("serves")?.outcome, "passed");
    assert.equal(byTitle.get("adds")?.outcome, "passed");
    assert.equal(byTitle.get("inner")?.outcome, "passed");
    assert.equal(byTitle.get("inner")?.fullTitle, "outer inner");
    assert.deepEqual(byTitle.get("inner")?.suitePath, ["outer"]);
    assert.equal(byTitle.get("fails")?.outcome, "failed");
    assert.equal(byTitle.get("fails")?.err?.message, "boom");
    assert.deepEqual(ev.aliveFiles, [join(w.root, "test/a-handle.test.js")]);
  });

  test("a test that still runs when the waiting time is over is not cut, and the end follows its result by the waiting time", async (t) => {
    const w = startNodeTest(
      t,
      {
        "test/a-handle.test.js": handle,
        "test/b-slow.test.js": `
const { test } = require("node:test");
test("slow", async () => { ${touch("slow-started")} await new Promise((r) => setTimeout(r, ${String(idle * 4)})); });
test("after", () => { ${touch("after-done")} });
`,
      },
      { settings },
    );

    // The slow test is under way; the waiting time passes twice without a stop.
    const started = await w.waitFor(
      () => existsSync(join(w.root, "slow-started")),
      limit,
    );
    assert.notEqual(started, null);
    await new Promise((r) => setTimeout(r, idle * 2));
    assert.equal(w.markerSeen(), false, "the slow test was cut");
    assert.equal(
      w.lines().some((l) => l.ev === "end"),
      false,
    );

    const finished = await w.waitFor(
      () => existsSync(join(w.root, "after-done")),
      limit,
    );
    assert.notEqual(finished, null);
    const lastResult = Date.now();
    const stopped = await w.waitFor(w.markerSeen, limit);
    const waited = Date.now() - lastResult;

    assert.notEqual(stopped, null, "the reporter never announced the end");
    assert.equal(resultOf(w.lines(), "slow")?.outcome, "passed");
    assert.ok(
      waited >= idle * 0.7,
      `the end came ${String(waited)} ms after the last result, before the waiting time of ${String(idle)} ms`,
    );
    assert.equal(w.events().ended, true);
  });

  test("a file that has announced no test yet, because its import is slow, blocks the end", async (t) => {
    const w = startNodeTest(
      t,
      {
        "test/a-handle.test.js": handle,
        "test/b-late.test.mjs": `
await new Promise((r) => setTimeout(r, ${String(idle * 4)}));
const { test } = await import("node:test");
test("late", () => {});
`,
      },
      {
        settings,
        args: ["test/a-handle.test.js", "test/b-late.test.mjs"],
      },
    );

    // The server file is done at once; the other file has announced nothing.
    const first = await w.waitFor(
      () => existsSync(join(w.root, "served")),
      limit,
    );
    assert.notEqual(first, null);
    await new Promise((r) => setTimeout(r, idle * 2));
    assert.equal(w.markerSeen(), false, "the slow import was cut");

    const stopped = await w.waitFor(w.markerSeen, limit);

    assert.notEqual(stopped, null, "the reporter never announced the end");
    assert.equal(resultOf(w.lines(), "late")?.outcome, "passed");
    assert.deepEqual(w.events().aliveFiles, [
      join(w.root, "test/a-handle.test.js"),
    ]);
  });

  test("a project without an open handle ends by itself, once, and the timer does not hold the process", async (t) => {
    // No waiting time is set: the default of 30 seconds would show as a run
    // that takes that long.
    const w = startNodeTest(t, {
      "test/b-pass.test.js": `
const { test } = require("node:test");
test("adds", () => {});
`,
    });

    const code = await w.exitCodeWithin(limit);

    assert.equal(code, 0, w.stderr());
    assert.equal(w.stderr().split(marker).length - 1, 1, "one end marker");
    const ev = w.events();
    assert.equal(ev.ended, true);
    assert.deepEqual(ev.aliveFiles, []);
    assert.equal(ev.tests[0]?.outcome, "passed");
  });

  test("a JSPF_EXIT_AFTER_MS in the project's environment changes nothing: the waiting time is the settings file's", async (t) => {
    // A project that sets it in its own test script must not shorten the wait
    // of the tool: the end comes after the 2.5 seconds of the file, and not
    // after the 1 ms of the variable.
    const waitMs = 2_500;
    const w = startNodeTest(
      t,
      { "test/a-handle.test.js": handle },
      {
        settings: JSON.stringify({ reporterQuietMs: waitMs }),
        env: { JSPF_EXIT_AFTER_MS: "1" },
      },
    );

    const took = await w.waitFor(w.markerSeen, limit);

    assert.ok(took !== null, "the reporter never announced the end");
    assert.ok(took >= waitMs, `the end came after ${String(took)} ms`);
  });

  for (const [name, text] of [
    ["not JSON", "{ this is not json"],
    ["empty", ""],
    ["not an object", "5"],
    ["a null waiting time", '{"reporterQuietMs":null}'],
    ["a waiting time that is not positive", '{"reporterQuietMs":-1}'],
  ] as const) {
    test(`a settings file that is ${name} does not break the run: the reporter keeps its default and writes every event`, async (t) => {
      const w = startNodeTest(
        t,
        {
          "test/b-pass.test.js": `
const { test } = require("node:test");
test("adds", () => {});
`,
        },
        { settings: text },
      );

      const code = await w.exitCodeWithin(limit);

      assert.equal(code, 0, w.stderr());
      assert.equal(w.events().ended, true);
      assert.equal(w.events().tests[0]?.outcome, "passed");
      assert.doesNotMatch(w.stderr(), /Error/);
    });
  }
});
