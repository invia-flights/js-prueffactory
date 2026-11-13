import assert from "node:assert/strict";
import { test } from "node:test";

import { legacyModeRequested, maxWalkWords } from "./eslint_legacy_mode.ts";

const v = "ESLINT_USE_FLAT_CONFIG=false";

const walked = (scripts: ReadonlyMap<string, string>) =>
  legacyModeRequested(scripts);
const requested = (scripts: ReadonlyMap<string, string>): boolean =>
  walked(scripts).requested;

const asked: [string, Record<string, string>][] = [
  ["the variable in front of eslint", { lint: `${v} eslint .` }],
  [
    "the variable with a quoted value",
    { lint: `ESLINT_USE_FLAT_CONFIG="false" eslint .` },
  ],
  ["cross-env", { lint: `cross-env ${v} eslint .` }],
  ["a path to the binary", { lint: `${v} ./node_modules/.bin/eslint .` }],
  ["npx", { lint: `${v} npx --no-install eslint .` }],
  ["npm exec", { lint: `${v} npm exec -- eslint .` }],
  ["eslint in a later step", { lint: `tsc --noEmit && ${v} eslint .` }],
  [
    "a script that runs eslint through npm run",
    { lint: "npm run lint:js", "lint:js": `${v} eslint .` },
  ],
  [
    "the variable in front of npm run",
    { lint: `${v} npm run lint:js`, "lint:js": "eslint ." },
  ],
  [
    "the variable set in a script that no other script reaches",
    { prelint: "echo hi", "lint:legacy": `${v} eslint --fix .` },
  ],
  [
    "an npm run chain of two levels",
    {
      lint: "npm run a",
      a: `${v} npm run b`,
      b: "eslint .",
    },
  ],
];

for (const [what, scripts] of asked) {
  test(`legacy mode is requested by ${what}`, () => {
    assert.equal(requested(new Map(Object.entries(scripts))), true);
  });
}

const notAsked: [string, Record<string, string>][] = [
  ["no script", {}],
  ["a script that runs eslint without the variable", { lint: "eslint ." }],
  [
    "the variable with another value",
    { lint: "ESLINT_USE_FLAT_CONFIG=true eslint ." },
  ],
  ["the variable for another program", { lint: `${v} prettier --check .` }],
  [
    "the variable in one step and eslint in another",
    { lint: `${v} echo hi && eslint .` },
  ],
  [
    "the variable in a script that nobody runs eslint through",
    { lint: "npm run a", a: "eslint .", other: `${v} echo hi` },
  ],
  [
    "cross-env-shell, which is no cross-env",
    { lint: `cross-env-shell ${v} eslint .` },
  ],
  [
    "a script that needs a shell",
    { lint: `${v} eslint . || true`, again: `${v} eslint . | cat` },
  ],
  ["a name that only ends in eslint", { lint: `${v} not-eslint .` }],
  [
    "scripts that call each other in a circle",
    { a: `${v} npm run b`, b: "npm run a" },
  ],
  [
    "an npm run of a script the package does not have",
    { lint: `${v} npm run gone` },
  ],
];

for (const [what, scripts] of notAsked) {
  test(`legacy mode is not requested by ${what}`, () => {
    assert.equal(requested(new Map(Object.entries(scripts))), false);
  });
}

// --- the walk is bounded by the size of the scripts ---

/** chain is scripts s0 to s<levels>: each runs the next, the last one runs eslint. */
function chain(levels: number, first: string): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < levels; i++) {
    m.set(`s${String(i)}`, `${i === 0 ? first : ""} npm run s${String(i + 1)}`);
  }
  m.set(`s${String(levels)}`, "eslint .");
  return m;
}

test("legacy mode follows npm run five levels deep and no further", () => {
  assert.equal(requested(chain(5, v)), true);
  assert.equal(requested(chain(6, v)), false);
});

test("scripts that each call every later script are read once each, not once per path", () => {
  // 40 scripts, every one runs all the later ones: 2^39 paths.
  const dense = new Map<string, string>();
  for (let i = 0; i < 40; i++) {
    const calls: string[] = [];
    for (let j = i + 1; j < 40; j++) {
      calls.push(`npm run s${String(j)}`);
    }
    dense.set(`s${String(i)}`, calls.join(" && ") || "echo end");
  }

  const none = walked(dense);
  assert.equal(none.requested, false);
  assert.equal(none.decided, true);
  // Each script is read once: 780 steps of three words (2,342 words in all),
  // however many paths lead to it.
  assert.ok(none.words <= 2400, `${String(none.words)} words`);
  // The same graph with the variable at the top and eslint at the bottom
  // reaches it through its shortest path.
  dense.set("s0", `${v} npm run s1`);
  dense.set("s39", "eslint .");
  const found = walked(dense);
  assert.equal(found.requested, true);
  assert.ok(found.words <= 2 * 2400, `${String(found.words)} words`);
});

test("scripts that set the variable to different values on the way are each read once per value", () => {
  const m = new Map<string, string>();
  for (let i = 0; i < 40; i++) {
    const next = `s${String(i + 1)}`;
    m.set(
      `s${String(i)}`,
      `ESLINT_USE_FLAT_CONFIG=true npm run ${next} && ESLINT_USE_FLAT_CONFIG=false npm run ${next} && npm run ${next}`,
    );
  }
  m.set("s40", "echo end");

  const w = walked(m);
  assert.equal(w.requested, false);
  assert.equal(w.decided, true);
  // 40 scripts of three steps (four words each, at most five), each read for
  // the three classes of the value it inherits.
  assert.ok(w.words <= 40 * 3 * 3 * 5, `${String(w.words)} words`);
});

test("a package with thousands of scripts of many steps is read within the budget of words, and the walk says it is not decided", () => {
  // 3,000 scripts of 100 steps: 300,000 steps, more than the walk reads. The
  // script that asks for legacy mode comes last.
  const m = new Map<string, string>();
  const steps = Array.from({ length: 100 }, () => "echo hi").join(" && ");
  for (let i = 0; i < 3000; i++) {
    m.set(`s${String(i)}`, steps);
  }
  m.set("lint", `${v} eslint .`);

  assert.deepEqual(walked(m), {
    requested: false,
    decided: false,
    words: maxWalkWords,
  });
});

test("a package with thousands of scripts of long steps is read within the same budget of words", () => {
  // 3,000 scripts of 100 steps of 200 words each: 60 million words. A step
  // of assignments is the one that costs the most to skip.
  const m = new Map<string, string>();
  const step = Array.from({ length: 200 }, (_, i) => `A${String(i)}=1`).join(
    " ",
  );
  const script = Array.from({ length: 100 }, () => `${step} echo`).join(" && ");
  for (let i = 0; i < 3000; i++) {
    m.set(`s${String(i)}`, script);
  }
  m.set("lint", `${v} eslint .`);

  const w = walked(m);
  assert.equal(w.requested, false);
  assert.equal(w.decided, false);
  assert.equal(w.words, maxWalkWords);
});

test("a walk that finds the request before its budget ends is decided", () => {
  const w = walked(new Map([["lint", `${v} eslint .`]]));
  assert.deepEqual(w, { requested: true, decided: true, words: 3 });
});

test("only whether the inherited value is false, another value or none decides what a script finds", () => {
  // 40 levels, every one passes a new value to the next: the number of
  // distinct values must not multiply the work, and the result stays right.
  const m = new Map<string, string>();
  for (let i = 0; i < 40; i++) {
    const next = `s${String(i + 1)}`;
    const calls = Array.from(
      { length: 30 },
      (_, k) => `ESLINT_USE_FLAT_CONFIG=v${String(k)} npm run ${next}`,
    );
    m.set(`s${String(i)}`, calls.join(" && "));
  }
  m.set("s40", "eslint .");
  assert.equal(requested(m), false);
  m.set("s0", `${v} npm run s1`);
  m.set("s1", "npm run s2");
  m.set("s2", "eslint .");
  assert.equal(requested(m), true);
});

test("a script with more than the steps a script may have is read as none", () => {
  const steps = Array.from({ length: 201 }, () => "echo hi");
  steps.push(`${v} eslint .`);
  assert.equal(requested(new Map([["lint", steps.join(" && ")]])), false);
});
