import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import {
  type Project,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import { SeverityError, SeverityWarning } from "../resultset/types.ts";
import { part, score } from "./benchmark.testutil.ts";

// Seam B: "Gates never change the score" holds by construction. The Manifest,
// Install and Test smells parts select their Findings by rule and severity, so
// no change of which Findings are Gates (a change of the Execution profile)
// moves a part. No measure of the part table reads a Finding's `gate`.

/** project holds Findings of the three parts, with Gate flags as given. */
function project(gate: (isError: boolean) => boolean): Project {
  const p = scoredProject();
  const add = (
    check: string,
    rule: string,
    severity: typeof SeverityError | typeof SeverityWarning,
  ): void => {
    const isError = severity === SeverityError;
    p.add(check, rule, gate(isError), (f) => {
      f.severity = severity;
    });
  };
  add("package.manifest", "lockfile-specifier-mismatch", SeverityError);
  add("package.manifest", "manifest-invalid", SeverityError);
  add("package.manifest", "lockfile-missing", SeverityWarning);
  add("package.manifest", "lockfile-specifier-changed", SeverityWarning);
  add("package.install", "install-failed", SeverityError);
  add("package.install", "install-failed", SeverityError);
  add("package.install", "install-failed", SeverityError);
  add("tests.smells", "mocha/no-exclusive-tests", SeverityError);
  add("tests.smells", "mocha/no-pending-tests", SeverityWarning);
  add("tests.smells", "mocha/no-pending-tests", SeverityWarning);
  add("tests.smells", "focused-test-without-effect", SeverityWarning);
  return p;
}

function reading(p: Project, id: string) {
  const got = part(score(p).benchmark, id);
  return {
    state: got.state,
    raw_value: got.raw_value,
    n_eff: got.n_eff,
    score: got.score,
  };
}

describe("the parts that count Findings of a defect ignore the Gate flag", () => {
  const flags: [string, (isError: boolean) => boolean][] = [
    ["every Finding a Gate", () => true],
    ["no Finding a Gate", () => false],
    ["only the warnings Gates", (isError) => !isError],
  ];
  const wantRaw: Record<string, number> = {
    manifest: 2,
    install: 3,
    smells: 3,
  };
  const wantScore: Record<string, number> = {
    manifest: 0,
    install: 0,
    smells: 66,
  };

  for (const id of ["manifest", "install", "smells"]) {
    for (const [name, gate] of flags) {
      test(`${id}: ${name}`, () => {
        const got = reading(project(gate), id);
        assert.equal(got.raw_value, wantRaw[id]);
        assert.equal(got.score, wantScore[id]);
      });
    }
  }

  test("a package without a lockfile scores 50 with the flag set or cleared", () => {
    for (const gate of [true, false]) {
      const p = scoredProject();
      p.add("package.manifest", "lockfile-missing", gate, (f) => {
        f.severity = SeverityWarning;
      });
      const got = reading(p, "manifest");
      assert.equal(got.raw_value, 1);
      assert.equal(got.score, 50);
    }
  });
});

describe("no measure of the part table reads a Finding's gate field", () => {
  const dir = fileURLToPath(new URL("./", import.meta.url));
  // score.ts builds the Verdict from the Gates, and nothing else may read them.
  const sources = readdirSync(dir)
    .filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".test.ts") &&
        !f.endsWith(".testutil.ts") &&
        f !== "score.ts",
    )
    .sort();

  /** readsGate lists the places where a source names a property `gate`. */
  function readsGate(text: string, file: string): string[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (n: ts.Node): void => {
      const at = (): string =>
        `${file}:${String(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1)}`;
      if (ts.isPropertyAccessExpression(n) && n.name.text === "gate") {
        found.push(at());
      } else if (
        ts.isElementAccessExpression(n) &&
        ts.isStringLiteralLike(n.argumentExpression) &&
        n.argumentExpression.text === "gate"
      ) {
        found.push(at());
      } else if (
        ts.isBindingElement(n) &&
        ((n.propertyName ?? n.name).getText(sf) === "gate" ||
          (n.propertyName ?? n.name).getText(sf) === '"gate"')
      ) {
        found.push(at());
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  test("the sources of the scorer, but score.ts, do not name it", () => {
    assert.ok(sources.includes("parts.ts") && sources.includes("profile.ts"));
    const hits = sources.flatMap((f) =>
      readsGate(readFileSync(join(dir, f), "utf8"), f),
    );
    assert.deepEqual(hits, []);
  });

  test("the check finds a read of the field in each form", () => {
    assert.equal(readsGate("const a = (f) => f.gate;", "x.ts").length, 1);
    assert.equal(readsGate('const a = (f) => f["gate"];', "x.ts").length, 1);
    assert.equal(readsGate("const { gate } = f;", "x.ts").length, 1);
    assert.equal(readsGate("const a = (f) => f.gates;", "x.ts").length, 0);
  });
});
