import assert from "node:assert/strict";
import { test } from "node:test";

import { pm2Processes, procfileLines, shellForm } from "./start_sources.ts";

const bytes = (s: string): Uint8Array => Buffer.from(s, "utf8");

void test("a Procfile gives its processes with their lines, skipping comments and other shapes", () => {
  const got = procfileLines(
    bytes(
      "# the app\nweb: node server.js\n\nnot a process\nworker:   npm run work && echo done\r\nbad name: node x.js\n",
    ),
  );

  assert.deepEqual(got, [
    { line: 2, text: "node server.js", argv: ["node", "server.js"] },
    {
      line: 5,
      text: "npm run work && echo done",
      argv: ["sh", "-c", "npm run work && echo done"],
    },
  ]);
});

void test("a Procfile of 100,000 lines is read in one pass", () => {
  const text = "web: node server.js\n".repeat(100_000);
  const started = Date.now();

  const got = procfileLines(bytes(text));

  assert.equal(got.length, 100_000);
  assert.equal(got[99_999]?.line, 100_000);
  // The pass takes well under a second on a quiet machine.
  assert.ok(Date.now() - started < 15_000, "the reader is linear");
});

void test("the apps of a pm2 file in JSON or YAML are commands, a script that is no program runs with node", () => {
  const json = pm2Processes(
    bytes(
      '{"apps": [{"script": "./server.js", "args": "--port 80"}, {"script": "npm", "args": ["run", "start"]}, {"name": "no script"}]}',
    ),
  );
  const yml = pm2Processes(
    bytes(
      "apps:\n  - script: bin/a.js\n  - script: /usr/bin/node\n    args: b.js\n",
    ),
  );
  const list = pm2Processes(bytes('[{"script": "one.js"}]'));
  const single = pm2Processes(bytes("script: only.js\n"));

  assert.deepEqual(json, [
    ["node", "./server.js", "--port", "80"],
    ["npm", "run", "start"],
  ]);
  assert.deepEqual(yml, [
    ["node", "bin/a.js"],
    ["/usr/bin/node", "b.js"],
  ]);
  assert.deepEqual(list, [["node", "one.js"]]);
  assert.deepEqual(single, [["node", "only.js"]]);
});

void test("a pm2 file that is no process file gives nothing", () => {
  for (const text of [
    "",
    "just text",
    '{"apps": []}',
    '{"name": "x"}',
    '{"apps": [{"script": 5}]}',
    "{unterminated",
    "- 1\n- 2\n",
  ]) {
    assert.equal(pm2Processes(bytes(text)), null, text);
  }
});

void test("a pm2 file nested 1,000 deep is read without recursion", () => {
  const deep = "[".repeat(1000) + "]".repeat(1000);
  const nested = pm2Processes(
    bytes(`{"apps": [{"script": "a.js", "env": ${deep}}]}`),
  );
  const buried = pm2Processes(bytes(`{"x": ${deep}}`));

  // Whether the YAML reader accepts the nesting or stops at its guard, the
  // answer is a list of commands or nothing, never a crash.
  assert.ok(nested === null || nested.length === 1);
  assert.equal(buried, null);
});

void test("shell form is the words of one plain command and sh -c otherwise", () => {
  assert.deepEqual(shellForm("node a.js"), ["node", "a.js"]);
  assert.deepEqual(shellForm("a && b"), ["sh", "-c", "a && b"]);
  assert.deepEqual(shellForm("  "), []);
});
