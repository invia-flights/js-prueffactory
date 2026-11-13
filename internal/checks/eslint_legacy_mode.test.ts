import assert from "node:assert/strict";
import { test } from "node:test";

import { legacyModeRequested } from "./eslint_legacy_mode.ts";

const v = "ESLINT_USE_FLAT_CONFIG=false";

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
    assert.equal(legacyModeRequested(new Map(Object.entries(scripts))), true);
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
    assert.equal(legacyModeRequested(new Map(Object.entries(scripts))), false);
  });
}
