import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Spec 22, finding S12: the README's list of what report.md holds names the
// sections in the order of the headings of a golden report.md.

const readme = readFileSync(
  fileURLToPath(new URL("../../README.md", import.meta.url)),
  "utf8",
);
const goldenRoot = fileURLToPath(
  new URL("../writer/testdata/golden/", import.meta.url),
);

function headingsOf(md: string): string[] {
  return md
    .split("\n")
    .filter((l) => l.startsWith("## "))
    .map((l) => l.slice(3));
}

/** listed returns the headings the README's list of report.md sections names. */
function listed(): string[] {
  const start = readme.indexOf(
    "`report.md` puts the most important parts first:",
  );
  assert.ok(
    start >= 0,
    "the README no longer has the list of report.md sections",
  );
  const names: string[] = [];
  for (const line of readme.slice(start).split("\n").slice(1)) {
    if (line === "") {
      if (names.length > 0) {
        break;
      }
      continue;
    }
    const m = /^\d+\. `([^`]+)`/.exec(line);
    if (m !== null) {
      names.push(m[1] ?? "");
    }
  }
  return names;
}

test("the README lists the sections of report.md in the order of the golden headings", () => {
  const want = headingsOf(
    readFileSync(`${goldenRoot}benchmark-pass/report.md`, "utf8"),
  );
  assert.ok(want.length > 5);
  assert.deepEqual(listed(), want);
});

test("every golden report.md has the headings the README lists", () => {
  const names = listed();
  for (const dir of readdirSync(goldenRoot)) {
    const got = headingsOf(
      readFileSync(`${goldenRoot}${dir}/report.md`, "utf8"),
    );
    assert.deepEqual(got, names, dir);
  }
});
