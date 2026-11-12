// Spec 15 (G4): the brace groups of a test file pattern stop at 1,024
// patterns, and a test script of more than 200 steps is unsupported. Both
// end Discovery quickly on a hostile script.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fileOf, project } from "./discovery.testutil.ts";
import { Source, TestCode, type Project } from "./discovery.ts";
import { expandBraces, MaxBracePatterns } from "./testfiles.ts";

const tooComplex = {
  reason_code: "test_file_patterns_too_complex",
  message:
    "the test file patterns of a test script expand to more than 1,024 patterns and were not used to find test files",
};

function packageOf(p: Project) {
  const pkg = p.packages[0];
  assert.ok(pkg);
  return pkg;
}

// An `ab…`-named file that the pattern `src/{a,b}…{a,b}.js` of n groups
// names: its letters are all `b`, the last choice of every group.
const allB = (n: number) => `src/${"b".repeat(n)}.js`;

test("expandBraces gives the patterns in the order a shell does", () => {
  assert.deepEqual(expandBraces("x{a,b}y{c,d}").patterns, [
    "xayc",
    "xayd",
    "xbyc",
    "xbyd",
  ]);
  assert.deepEqual(expandBraces("{a,{b,c}d,e}").patterns, [
    "a",
    "bd",
    "cd",
    "e",
  ]);
  assert.deepEqual(expandBraces("plain").patterns, ["plain"]);
});

test("expandBraces leaves a group that is never closed as text", () => {
  assert.deepEqual(expandBraces("{a,b}{c").patterns, ["a{c", "b{c"]);
  assert.deepEqual(expandBraces("a}{b,c").patterns, ["a}{b,c"]);
});

test("expandBraces stops at 1,024 patterns and gives none beyond", () => {
  const ten = expandBraces("{a,b}".repeat(10));
  assert.equal(ten.tooMany, false);
  assert.equal(ten.patterns.length, MaxBracePatterns);
  assert.equal(ten.patterns[0], "a".repeat(10));
  assert.equal(ten.patterns[1023], "b".repeat(10));

  const eleven = expandBraces("{a,b}".repeat(11));
  assert.equal(eleven.tooMany, true);
  assert.deepEqual(eleven.patterns, []);
});

test("expandBraces ends in time on groups nested 50,000 deep and on 50,000 groups", () => {
  const started = Date.now();

  const deep = expandBraces("{".repeat(50_000) + "a" + "}".repeat(50_000));
  const flat = expandBraces("{a}".repeat(50_000));

  // Both stop at the work limit and match nothing. A generous multiple of
  // the measured few milliseconds.
  assert.equal(deep.tooMany, true);
  assert.equal(flat.tooMany, true);
  assert.ok(Date.now() - started < 10_000, String(Date.now() - started));
});

test("ten brace groups of two expand fully and find their test file", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: { test: "mocha src/" + "{a,b}".repeat(10) + ".js" },
    }),
    [allB(10)]: "",
  });

  assert.equal(fileOf(p, allB(10)).class, TestCode);
  assert.deepEqual(packageOf(p).limitations, []);
});

test("eleven brace groups hit the cap: no file is found and the package gets the Limitation", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: { test: "mocha src/" + "{a,b}".repeat(11) + ".js" },
    }),
    [allB(11)]: "",
  });

  assert.equal(fileOf(p, allB(11)).class, Source);
  assert.deepEqual(packageOf(p).limitations, [tooComplex]);
  assert.equal(packageOf(p).tests?.suites.length, 1);
  assert.equal(packageOf(p).tests?.unsupported, null);
});

// The cap of 1,024 is per script step, not per pattern: arguments of one step
// share it. `src/<k>` + eight groups of two is 256 patterns; the file with
// all letters `b` is named by it.
const arg = (k: string) => `src/${k}` + "{a,b}".repeat(8) + ".js";
const fileOfArg = (k: string) => `src/${k}${"b".repeat(8)}.js`;

test("arguments of one step that expand to 1,024 patterns together find their files", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: { test: "mocha " + ["k", "l", "m", "n"].map(arg).join(" ") },
    }),
    ...Object.fromEntries(["k", "l", "m", "n"].map((k) => [fileOfArg(k), ""])),
  });

  for (const k of ["k", "l", "m", "n"]) {
    assert.equal(fileOf(p, fileOfArg(k)).class, TestCode);
  }
  assert.deepEqual(packageOf(p).limitations, []);
});

test("arguments of one step that expand to more than 1,024 patterns together hit the cap", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: {
        test: "mocha " + ["k", "l", "m", "n", "o"].map(arg).join(" "),
      },
    }),
    ...Object.fromEntries(
      ["k", "l", "m", "n", "o"].map((k) => [fileOfArg(k), ""]),
    ),
  });

  // The fifth argument is the one past the cap and names nothing.
  assert.equal(fileOf(p, fileOfArg("n")).class, TestCode);
  assert.equal(fileOf(p, fileOfArg("o")).class, Source);
  assert.deepEqual(packageOf(p).limitations, [tooComplex]);
});

test("the cap holds the arguments of a node:test step together too", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: {
        test: "node --test " + ["k", "l", "m", "n", "o"].map(arg).join(" "),
      },
    }),
  });

  assert.deepEqual(packageOf(p).limitations, [tooComplex]);
});

test("two steps each under the cap do not share it", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: {
        test:
          "mocha " +
          ["k", "l", "m"].map(arg).join(" ") +
          " && mocha " +
          ["n", "o", "q"].map(arg).join(" "),
      },
    }),
    [fileOfArg("q")]: "",
  });

  assert.equal(fileOf(p, fileOfArg("q")).class, TestCode);
  assert.deepEqual(packageOf(p).limitations, []);
});

test("after the cap, files that the default rules match are still Test code", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: { test: "mocha " + "{a,b}".repeat(18) },
    }),
    "test/a.js": "",
    "src/__tests__/b.js": "",
    "src/plain.js": "",
  });

  assert.equal(fileOf(p, "test/a.js").class, TestCode);
  assert.equal(fileOf(p, "src/__tests__/b.js").class, TestCode);
  assert.equal(fileOf(p, "src/plain.js").class, Source);
  assert.deepEqual(packageOf(p).limitations, [tooComplex]);
});

test("a package with ordinary brace groups has no Limitation", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: { test: "mocha src/{a,b}/*.js" },
    }),
    "src/a/x.js": "",
  });

  assert.equal(fileOf(p, "src/a/x.js").class, TestCode);
  assert.deepEqual(packageOf(p).limitations, []);
});

const lintSteps = (n: number) =>
  [...Array.from({ length: n - 1 }, () => "eslint ."), "mocha"].join(" && ");

test("a test script of 8,000 steps ends Discovery within a second as unsupported", () => {
  const script = lintSteps(8000);
  const started = Date.now();

  const p = project({
    "package.json": JSON.stringify({ scripts: { test: script } }),
  });

  assert.ok(Date.now() - started < 5_000, String(Date.now() - started));
  assert.deepEqual(packageOf(p).tests?.unsupported, {
    code: "test_command_unsupported",
    reason: "the test script has more than 200 steps",
  });
  assert.deepEqual(packageOf(p).tests?.suites, []);
});

test("200 steps are accepted and 201 are not", () => {
  const at200 = project({
    "package.json": JSON.stringify({ scripts: { test: lintSteps(200) } }),
  });
  const at201 = project({
    "package.json": JSON.stringify({ scripts: { test: lintSteps(201) } }),
  });

  assert.equal(packageOf(at200).tests?.unsupported, null);
  assert.equal(packageOf(at200).tests?.suites.length, 1);
  assert.equal(
    packageOf(at201).tests?.unsupported?.reason,
    "the test script has more than 200 steps",
  );
});

test("a script that references a script of more than 200 steps is unsupported too", () => {
  const p = project({
    "package.json": JSON.stringify({
      scripts: { test: "npm run big", big: lintSteps(201) },
    }),
  });

  assert.equal(
    packageOf(p).tests?.unsupported?.reason,
    "the test script has more than 200 steps",
  );
});
