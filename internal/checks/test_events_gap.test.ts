// What a gap in the event file does to the results (spec 15, ticket 18; T4):
// a Limitation with the numbers, and no never_run result for a test whose
// result may be in the part that was not read.
import assert from "node:assert/strict";
import { test } from "node:test";

import { EventReader, parseTestEvents } from "./test_events.ts";
import { suiteResults } from "./test_report.ts";
import {
  endOfSuite,
  foundAdd,
  foundSub,
  lines,
  mochaNative,
  passedAdd,
  suiteInput,
} from "./test_report.testutil.ts";
import { eventGapLimitations } from "./test_visibility.ts";

test("a gap in the event file is a Limitation with the numbers, and a complete file has none", (t) => {
  const input = suiteInput(t, { "test/add.test.js": "x" });
  const whole = parseTestEvents(lines(foundAdd, passedAdd, endOfSuite));
  assert.deepEqual(eventGapLimitations(input, whole), []);

  const skipped = new EventReader({ line: 40 });
  skipped.write(lines(foundAdd, passedAdd, endOfSuite));
  const lineGap = eventGapLimitations(input, skipped.finish(null));
  assert.equal(lineGap.length, 1);
  assert.equal(lineGap[0]?.reason_code, "test_events_skipped");
  assert.equal(lineGap[0].check_id, "tests.existing");
  assert.equal(lineGap[0].path, "package.json");
  assert.ok(
    lineGap[0].message.startsWith(
      "2 lines of the test event file were longer than 40 bytes and were skipped.",
    ),
    lineGap[0].message,
  );

  const data = lines(foundAdd, passedAdd, endOfSuite);
  const cut = new EventReader({ file: 1 << 20, line: 1 << 20 });
  cut.write(data);
  const sizeGap = eventGapLimitations(input, cut.finish(data.length + 4096));
  assert.ok(
    sizeGap[0]?.message.startsWith(
      "The test event file is larger than 1 MiB, so only the first 1 MiB were read and the last 4096 bytes were not read.",
    ),
    sizeGap[0]?.message,
  );
});

test("a test whose result may be in the gap is not counted as never run, but one without a gap is", (t) => {
  const input = suiteInput(t, { "test/add.test.js": "x" });
  const reader = new EventReader({ line: 150 });
  reader.write(lines(foundAdd, foundSub, passedAdd, "x".repeat(200)));
  const gap = reader.finish(null);
  assert.equal(gap.skippedLines, 1);

  const r = suiteResults(input, gap, mochaNative);

  assert.deepEqual(
    r.testCases.map((c) => c.testCase.full_title),
    ["add adds"],
  );
  assert.equal(r.inventory.never_run, 0);

  // The same events without a gap: the test without a result never ran.
  const whole = suiteResults(
    input,
    parseTestEvents(lines(foundAdd, foundSub, passedAdd)),
    mochaNative,
  );
  assert.equal(whole.inventory.never_run, 1);
});
