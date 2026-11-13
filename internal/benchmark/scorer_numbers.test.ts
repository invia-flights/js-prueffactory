// Seam B without Docker: every number the scorer uses is defined in the
// profile module (profile.ts and profile_constants.ts), and so is in the
// Report's profile_constants or in a part's own row (x50). The README says
// the Report shows every raw value, constant and contribution; a number that
// sits in a measure or in the scorer would make that false without any test
// noticing. Spec 20, finding S11.
//
// The scorer modules may hold the numbers that are not constants of the
// profile: 0 and 1 (counters, sums and indexes), and in formula.ts the base 2
// of the formula and the factors 10 and 100 of the two roundings. Anything
// else, a weight, a threshold or a score such as 50, belongs in
// profile_constants.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const dir = fileURLToPath(new URL("./", import.meta.url));

/** profileModules are the modules that define the numbers; they may hold any. */
const profileModules = ["profile.ts", "profile_constants.ts"];

/**
 * notScoring are modules of the folder that hold no number of a score:
 * fingerprint.ts cuts a hash.
 */
const notScoring = ["fingerprint.ts"];

/** allowedIn lists the numbers a scorer module may hold, by module. */
const allowedIn: Readonly<Record<string, readonly string[]>> = {
  "formula.ts": ["0", "1", "2", "10", "100"],
};
const allowedEverywhere = ["0", "1"];

function scorerModules(): string[] {
  return readdirSync(dir)
    .filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".test.ts") &&
        !f.endsWith(".testutil.ts") &&
        !profileModules.includes(f) &&
        !notScoring.includes(f),
    )
    .sort();
}

/** numbersOf lists the numeric literals of a source with their line. */
function numbersOf(
  file: string,
  text: string,
): { value: string; line: number }[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: { value: string; line: number }[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isNumericLiteral(n)) {
      found.push({
        value: n.text,
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("a scorer module holds no number that the profile module does not define", () => {
  for (const file of scorerModules()) {
    test(file, () => {
      const allowed = allowedIn[file] ?? allowedEverywhere;
      const stray = numbersOf(file, readFileSync(join(dir, file), "utf8"))
        .filter((n) => !allowed.includes(n.value))
        .map((n) => `${file}:${String(n.line)} holds ${n.value}`);
      assert.deepEqual(
        stray,
        [],
        "move the number into profile_constants.ts and import it",
      );
    });
  }

  test("the check sees a number in a measure", () => {
    const seen = numbersOf(
      "parts.ts",
      "const missing = (n: number) => (n > 0 ? 50 : 100);\nconst w = 0.25;",
    );
    assert.deepEqual(
      seen.map((n) => n.value),
      ["0", "50", "100", "0.25"],
    );
  });

  test("the folder has scorer modules to check", () => {
    const modules = scorerModules();
    for (const must of ["parts.ts", "score.ts", "formula.ts"]) {
      assert.ok(modules.includes(must), `${must} is not scanned`);
    }
  });
});
