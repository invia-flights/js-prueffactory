// Seam B: producer.vcs_dirty in report.json and the mark in report.md (spec 24,
// ticket 02, finding C13).
import assert from "node:assert/strict";
import { test } from "node:test";

import { validate } from "../schema/schema.ts";
import { json } from "./json.ts";
import { handMade, md, parseReport } from "./render.testutil.ts";

const commit = "0123456789abcdef0123456789abcdef01234567";

test("report.json holds producer.vcs_dirty as a boolean next to the commit", () => {
  for (const dirty of [false, true]) {
    const s = handMade();
    s.producer.vcs_revision = commit;
    s.producer.vcs_dirty = dirty;
    const data = json(s);
    assert.deepEqual(validate(data), []);
    assert.deepEqual(parseReport(data).producer, {
      name: "js-prueffactory",
      version: "0.1.0",
      vcs_revision: commit,
      vcs_dirty: dirty,
    });
    const text = Buffer.from(data).toString("utf8");
    assert.match(
      text,
      new RegExp(
        `"vcs_revision": "${commit}",\\n *"vcs_dirty": ${String(dirty)}`,
      ),
    );
  }
});

test("report.md names a dirty build next to its commit and says nothing for a clean one", () => {
  const s = handMade();
  s.producer.vcs_revision = commit;
  s.producer.vcs_dirty = true;
  const dirty = md(s);
  const line = dirty.split("\n").find((l) => l.startsWith("- Tool build:"));
  assert.ok(line !== undefined, "no line for the build");
  assert.ok(line.includes(`\`${commit}\``), line);
  assert.ok(line.includes("dirty"), line);
  // The line sits in the block of facts at the top, before the result.
  assert.ok(dirty.indexOf(line) < dirty.indexOf("**Result:**"));

  s.producer.vcs_dirty = false;
  const clean = md(s);
  assert.equal(clean.includes("Tool build"), false);
  assert.equal(clean.includes("dirty"), false);
});

test("a build run from the sources is not dirty", () => {
  const s = handMade();
  s.producer.vcs_revision = null;
  s.producer.vcs_dirty = false;
  assert.deepEqual(validate(json(s)), []);
  assert.equal(md(s).includes("dirty"), false);
});

test("the schema rejects a vcs_dirty that is not a boolean, and a missing one", () => {
  const s = handMade();
  const data = JSON.parse(Buffer.from(json(s)).toString("utf8")) as {
    producer: Record<string, unknown>;
  };
  const check = (change: (p: Record<string, unknown>) => void): string[] => {
    const copy = structuredClone(data);
    change(copy.producer);
    return validate(Buffer.from(JSON.stringify(copy)));
  };
  assert.deepEqual(
    check((p) => {
      p.vcs_dirty = true;
    }),
    [],
  );
  assert.notDeepEqual(
    check((p) => {
      p.vcs_dirty = "true";
    }),
    [],
  );
  assert.notDeepEqual(
    check((p) => {
      p.vcs_dirty = null;
    }),
    [],
  );
  assert.notDeepEqual(
    check((p) => {
      delete p.vcs_dirty;
    }),
    [],
  );
});
