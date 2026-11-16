// The quoted text of a refused test script in Discovery's reason. What else a
// test script gives (the Suites, the steps left out, the reasons of a refusal)
// is tested through list-checks in
// internal/cli/list_checks_test_scripts.test.ts; list-checks shortens each
// quoted text after the redaction, so the whole text and the safety cap are
// only visible here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { maxQuotedSourceBytes, resolveTestScript } from "./discovery.ts";

const scripts = (o: Record<string, string>) => new Map(Object.entries(o));

// Redact then cut (spec 22, review of part B): Discovery has no Redactor, so it
// never cuts a quoted text; the consumers that print a reason shorten it after
// the redaction. A text over the safety cap is not shown at all.
test("a reason quotes a refused step whole, and not at all above the safety cap", () => {
  const long = `deploy ${"word ".repeat(300)}end`;
  const whole = resolveTestScript(scripts({ test: `mocha && ${long}` }));
  assert.ok(whole.unsupported?.reason.includes(`\`${long}\``), "kept whole");
  assert.ok(!whole.unsupported?.reason.includes("cut"), "no marker");

  const huge = `deploy ${"word ".repeat(maxQuotedSourceBytes / 5)}end`;
  const none = resolveTestScript(scripts({ test: `mocha && ${huge}` }));
  const reason = none.unsupported?.reason ?? "";
  assert.ok(
    reason.includes(
      `(not shown: longer than ${String(maxQuotedSourceBytes)} bytes)`,
    ),
    reason,
  );
  assert.ok(!reason.includes("word"), "no part of the text is shown");
  assert.ok(reason.length < 500, String(reason.length));
});
