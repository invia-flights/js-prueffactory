import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanUp, hold } from "./lastresort.ts";

// The cleanup step of the internal error path on its own: the process seam
// cannot shorten its 60 second limit, so the limit is a parameter here.

function collect(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    write: (line) => {
      lines.push(line);
    },
  };
}

test("a cleanup that hangs is given up after the limit and the others still ran", async () => {
  const done: string[] = [];
  const gone = [
    hold({
      cleanup: () => {
        done.push("oldest");
      },
    }),
    hold({ cleanup: () => new Promise<void>(() => undefined) }),
    hold({
      cleanup: () => {
        done.push("newest");
      },
    }),
  ];
  const out = collect();
  const began = Date.now();

  await cleanUp(100, out.write);

  // A generous bound: the limit is a tenth of a second.
  assert.ok(Date.now() - began < 20_000, "the cleanup waited for the hang");
  // Newest first; the one behind the hang never ran.
  assert.deepEqual(done, ["newest"]);
  assert.equal(out.lines.length, 1);
  assert.match(
    out.lines[0] ?? "",
    /did not finish within 0\.1s; it was given up/,
  );
  for (const g of gone) {
    g();
  }
});

test("a cleanup that fails is a warning, the next one still runs and the leftovers come last", async () => {
  const done: string[] = [];
  hold({
    cleanup: () => {
      done.push("second");
    },
    leftovers: () => ["docker rm the-leftover"],
  });
  hold({
    cleanup: () => {
      throw new Error("the daemon said no");
    },
  });
  const out = collect();

  await cleanUp(10_000, out.write);

  assert.deepEqual(done, ["second"]);
  assert.equal(out.lines.length, 2);
  assert.match(
    out.lines[0] ?? "",
    /warning: cleanup failed: the daemon said no/,
  );
  assert.equal(out.lines[1], "docker rm the-leftover");
});

test("what was given back is not cleaned up, and nothing is held after a cleanup", async () => {
  const done: string[] = [];
  const give = hold({
    cleanup: () => {
      done.push("given back");
    },
  });
  hold({
    cleanup: () => {
      done.push("held");
    },
  });
  give();

  await cleanUp(10_000, () => undefined);
  await cleanUp(10_000, () => undefined);

  assert.deepEqual(done, ["held"]);
});
