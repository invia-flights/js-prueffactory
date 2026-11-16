// The one function that cuts a list of Findings (spec 25, ticket 08, finding
// Q14): the cap, the Limitation `findings_cut` with the number kept and the
// number left out, and the status of the Check.
import assert from "node:assert/strict";
import { test } from "node:test";

import { StatusPartial, StatusToolError } from "../resultset/types.ts";
import { newLocation } from "../resultset/zero.ts";
import {
  cutFindings,
  cutLocations,
  joinUpToSize,
  maxFindings,
  maxLocations,
  partialForCapped,
} from "./cut_findings.ts";
import type { Result } from "./input.ts";

const numbers = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

test("a list within the cap is kept whole and gives no Limitation", () => {
  for (const n of [0, 1, maxFindings - 1, maxFindings]) {
    const cut = cutFindings(numbers(n), { checkID: "x.y", what: "hits" });
    assert.equal(cut.kept.length, n);
    assert.equal(cut.cut, 0);
    assert.equal(cut.limitation, null);
  }
});

const cases: {
  name: string;
  total: number;
  spec: Parameters<typeof cutFindings>[1];
  already?: number;
  message: string;
}[] = [
  {
    name: "one more than the cap",
    total: maxFindings + 1,
    spec: { checkID: "x.y", what: "hits" },
    message:
      "The Report keeps the first 2000 hits; 1 more were found and are left out.",
  },
  {
    name: "the largest are kept",
    total: maxFindings + 30,
    spec: { checkID: "x.y", what: "clones of jscpd", order: "largest" },
    message:
      "The Report keeps the 2000 largest clones of jscpd; 30 more were found and are left out.",
  },
  {
    name: "a note after the count",
    total: maxFindings + 2,
    spec: { checkID: "x.y", what: "errors", note: "The metric has them all." },
    message:
      "The Report keeps the first 2000 errors; 2 more were found and are left out. The metric has them all.",
  },
  {
    name: "what the tool dropped before the list was made counts",
    total: 10,
    already: 7,
    spec: { checkID: "x.y", what: "hits" },
    message:
      "The Report keeps the first 2000 hits; 7 more were found and are left out.",
  },
  {
    name: "a cap of the Check's own",
    total: 15,
    spec: { checkID: "x.y", what: "hits", cap: 10 },
    message:
      "The Report keeps the first 10 hits; 5 more were found and are left out.",
  },
];

for (const c of cases) {
  test(`the cut Limitation words it: ${c.name}`, () => {
    const cut = cutFindings(numbers(c.total), c.spec, c.already);
    assert.equal(cut.limitation?.reason_code, "findings_cut");
    assert.equal(cut.limitation.check_id, "x.y");
    assert.equal(cut.limitation.message, c.message);
    assert.equal(cut.kept.length, Math.min(c.total, c.spec.cap ?? maxFindings));
    assert.deepEqual(cut.kept, numbers(cut.kept.length), "the first ones stay");
  });
}

test("the Limitation names the path a Check gives it", () => {
  const cut = cutFindings(numbers(maxFindings + 1), {
    checkID: "x.y",
    what: "hits",
    path: "package.json",
  });
  assert.equal(cut.limitation?.path, "package.json");
});

test("a Check that completed becomes partial with findings_cut; any other status stays", () => {
  const done: Result = { status: "completed" };
  partialForCapped(done, "too many");
  assert.equal(done.status, StatusPartial);
  assert.equal(done.reasonCode, "findings_cut");
  assert.equal(done.reason, "too many");

  const failed: Result = {
    status: StatusToolError,
    reasonCode: "tsc_failed",
    reason: "it failed",
  };
  partialForCapped(failed, "too many");
  assert.equal(failed.status, StatusToolError);
  assert.equal(failed.reasonCode, "tsc_failed");
  assert.equal(failed.reason, "it failed");
});

test("a Finding keeps its first 100 locations and says how many it left out", () => {
  const within = Array.from({ length: maxLocations }, (_, i) =>
    newLocation({ path: `src/f${String(i)}.js` }),
  );
  assert.deepEqual(cutLocations(within), { kept: within, note: "" });

  const many = Array.from({ length: maxLocations + 900 }, (_, i) =>
    newLocation({ path: `src/f${String(i)}.js` }),
  );
  const cut = cutLocations(many);
  assert.deepEqual(cut.kept, many.slice(0, maxLocations));
  assert.equal(
    cut.note,
    "The Finding lists the first 100 of 1000 files; 900 are left out.",
  );
});

test("parts are joined up to a size and never split", () => {
  assert.equal(joinUpToSize(["ab", "cd", "ef"], "-", 100), "ab-cd-ef");
  assert.equal(joinUpToSize(["ab", "cd", "ef"], "-", 5), "ab-cd");
  assert.equal(joinUpToSize(["ab", "cd", "ef"], "-", 4), "ab");
  assert.equal(joinUpToSize(["abcdef"], "-", 3), "");
  assert.equal(joinUpToSize([], "-", 3), "");
  assert.equal(joinUpToSize(["é", "é"], "", 3), "é", "bytes, not characters");
});
