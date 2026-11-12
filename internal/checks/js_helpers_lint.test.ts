// The in-container helpers (js/*.js) run on every Node major that a project
// may run, so ESLint parses them at the language level of the oldest one (spec
// 23, R4). These tests run the repository's own ESLint configuration on helper
// text and show what it reports.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ESLint } from "eslint";

const root = new URL("../../", import.meta.url).pathname;

async function lintHelper(source: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: root });
  const [result] = await eslint.lintText(source, {
    filePath: root + "internal/checks/js/probe.js",
  });
  return (result?.messages ?? []).map(
    (m) => `${m.ruleId ?? "parse error"}: ${m.message}`,
  );
}

test("a helper that uses syntax newer than the oldest project Node major fails the lint", async () => {
  // Regular expression modifiers are ES2025 syntax: Node 22 cannot parse them.
  const messages = await lintHelper(
    `"use strict";\nmodule.exports = /(?i:a)b/.test("Ab");\n`,
  );

  assert.equal(messages.length > 0, true, "the lint reports the syntax");
  assert.match(messages.join("\n"), /Invalid regular expression/);
});

test("the same helper without the newer syntax passes the lint", async () => {
  const messages = await lintHelper(
    `"use strict";\nmodule.exports = /ab/i.test("Ab");\n`,
  );

  assert.deepEqual(messages, []);
});

test("a helper with a regular expression that backtracks badly fails the lint", async () => {
  const messages = await lintHelper(
    `"use strict";\nmodule.exports = (s) => /a*a*b/.test(s);\n`,
  );

  assert.match(messages.join("\n"), /regexp\/no-super-linear-/);
});
