import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../cli/cli.testutil.ts";
import {
  dockerfileHeadBytes,
  firstInstructionIsFrom,
  startsWithFrom,
} from "./dockerfile_head.ts";

const bytes = (s: string): Uint8Array => Buffer.from(s, "latin1");

test("the first instruction after comments, directives and ARG lines decides", () => {
  const cases: [string, string, boolean][] = [
    ["plain", "FROM scratch", true],
    ["lower case", "from scratch", true],
    ["FROM alone", "FROM", true],
    ["tab after the word", "FROM\tscratch", true],
    ["leading blanks and comments", "\n\n  # note\n\nFROM x", true],
    [
      "a directive block",
      "# syntax=docker/dockerfile:1\n# check=skip=all\nFROM x",
      true,
    ],
    [
      "an ARG with continuation lines, a blank line and a comment inside",
      "ARG A=1 \\\n  B=2 \\\n\n# inside\n  C=3\nFROM x",
      true,
    ],
    [
      "an escape directive and a backtick continuation",
      "# escape=`\nARG A=1 `\n B=2\nFROM x",
      true,
    ],
    ["two ARG lines", "ARG A\nARG B\nFROM x", true],
    ["CRLF", "ARG A\r\nFROM x\r\n", true],
    ["a byte order mark", "\xEF\xBB\xBFFROM x", true],
    ["RUN first", "RUN true\nFROM x", false],
    ["LABEL first", "LABEL a=b\nFROM x", false],
    ["FROMAGE", "FROMAGE x", false],
    ["an empty file", "", false],
    ["only blank lines", "\n\n\n", false],
    ["only comments", "# FROM x\n# FROM y", false],
    ["only ARG", "ARG A=1", false],
    ["an ARG that continues into the last line", "ARG A=1 \\\nFROM x", false],
    ["a NUL byte", "FROM x\u0000", false],
    [
      "the default escape character after an escape directive for another",
      "# escape=`\nARG A=1 \\\nFROM x",
      true,
    ],
    [
      "an escape directive after a comment is no directive",
      "# note\n# escape=`\nARG A=1 \\\nFROM x",
      false,
    ],
  ];
  for (const [what, text, want] of cases) {
    assert.equal(firstInstructionIsFrom(bytes(text)), want, what);
  }
});

test("startsWithFrom reads a prefix of the file and says no for a file it cannot read", (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, "d"));
  writeFileSync(join(root, "from"), "FROM scratch\n" + "x".repeat(1 << 20));
  writeFileSync(
    join(root, "late"),
    "# ".padEnd(dockerfileHeadBytes + 10, "c") + "\nFROM scratch\n",
  );
  assert.equal(startsWithFrom(root, "from"), true);
  assert.equal(startsWithFrom(root, "late"), false);
  assert.equal(startsWithFrom(root, "missing"), false);
  assert.equal(startsWithFrom(root, "d"), false);
});
