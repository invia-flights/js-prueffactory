// Seam A without Docker: the help text and the README's flag table say the
// same (spec 22 ticket 14, finding C7).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { call, project, runMain } from "./cli.testutil.ts";
import { noDockerEnv } from "./listchecks.testutil.ts";
import { usageText } from "./usage_text.testutil.ts";

const readme = readFileSync(
  new URL("../../README.md", import.meta.url),
  "utf8",
);

interface FlagRow {
  flag: string;
  commands: string;
  defaultValue: string;
  meaning: string;
}

const plain = (cell: string): string => cell.replaceAll("`", "").trim();

// flagRows are the rows of the README's flag table, the table whose header
// starts with "| Flag |".
function flagRows(): FlagRow[] {
  const lines = readme.split("\n");
  const start = lines.findIndex((l) => l.startsWith("| Flag |"));
  assert.ok(start >= 0, "the README has no flag table");
  const rows: FlagRow[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) {
      break;
    }
    const cells = line.split("|").slice(1, -1);
    assert.equal(cells.length, 4, line);
    rows.push({
      flag: plain(cells[0] ?? ""),
      commands: plain(cells[1] ?? ""),
      defaultValue: plain(cells[2] ?? ""),
      meaning: plain(cells[3] ?? ""),
    });
  }
  return rows;
}

const words = (s: string): string => s.replaceAll(/\s+/g, " ");

describe("the help text and the README's flag table agree", () => {
  const rows = flagRows();

  test("the table has two rows for --format", () => {
    assert.deepEqual(
      rows.filter((r) => r.flag.startsWith("--format")).map((r) => r.commands),
      ["test, benchmark", "list-checks"],
    );
  });

  for (const row of rows) {
    test(`${row.flag} (${row.commands}) has its line with the same default`, async () => {
      const help = (await runMain(["help"])).stdout.toString();
      const line = `${row.flag}: ${row.commands}; default: ${row.defaultValue}`;
      assert.ok(
        help.includes(`\n  ${line}\n`),
        `the help text has no line "${line}":\n${help}`,
      );
    });
  }

  test("the sentence about --fast is the same in both", async () => {
    const sentence =
      "Lowers the default Budget to 30 minutes and skips the Checks that list-checks marks as skipped by --fast. This build marks none.";
    const fast = rows.find((r) => r.flag === "--fast");
    assert.equal(fast?.meaning, sentence);
    const help = (await runMain(["help"])).stdout.toString();
    assert.ok(words(help).includes(sentence), help);
    assert.ok(!help.includes("slow Checks"), help);
  });
});

describe("help, --help and -h", () => {
  for (const args of [["help"], ["--help"], ["-h"], ["help", "test"]]) {
    test(`js-prueffactory ${args.join(" ")} prints the usage text and exits with 0`, async () => {
      const got = await runMain(args);
      assert.equal(got.exitCode, 0);
      assert.equal(got.stderr.toString(), "");
      assert.equal(got.stdout.toString(), usageText);
    });
  }

  for (const command of ["test", "benchmark", "list-checks"]) {
    test(`${command} -h prints the same text and exits with 0`, async () => {
      const got = await runMain([command, "-h"]);
      assert.equal(got.exitCode, 0);
      assert.equal(got.stdout.toString(), usageText);
    });
  }

  test("the text names the help command", () => {
    assert.match(usageText, /^ {2}js-prueffactory help$/m);
  });
});

describe("a missing or unknown command prints the text on stderr", () => {
  test("no command", async () => {
    const got = await runMain([]);
    assert.equal(got.exitCode, 3);
    assert.equal(got.stdout.toString(), "");
    assert.equal(
      got.stderr.toString(),
      "js-prueffactory: no command given\n" + usageText,
    );
  });

  test("an unknown command", async () => {
    const got = await runMain(["frobnicate"]);
    assert.equal(got.exitCode, 3);
    assert.equal(got.stdout.toString(), "");
    assert.equal(
      got.stderr.toString(),
      'js-prueffactory: unknown command "frobnicate"\n' + usageText,
    );
  });
});

describe("list-checks takes one format", () => {
  test("a list is refused with a message that names both values", async (t) => {
    const r = await call(
      noDockerEnv(t),
      "list-checks",
      project(t),
      "--format",
      "json,markdown",
    );
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /--format must be markdown or json for list-checks/);
  });

  test("the README row for list-checks says the same", () => {
    const row = flagRows().find(
      (r) => r.flag.startsWith("--format") && r.commands === "list-checks",
    );
    assert.ok(row);
    assert.equal(row.defaultValue, "markdown");
    assert.ok(row.meaning.includes("markdown or json"), row.meaning);
    assert.ok(row.meaning.includes("stdout"), row.meaning);
    assert.ok(
      row.meaning.includes("json,markdown is a usage error"),
      row.meaning,
    );
  });
});
