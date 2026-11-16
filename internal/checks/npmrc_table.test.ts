// The tool's .npmrc parser against the shared table of cases
// (npmrc_cases.testutil.ts). registry_script.test.ts runs the same table
// against the registry helper of the container. A failed comparison names the
// case and the key and never prints a value: the secrets are in the table.
import assert from "node:assert/strict";
import { test } from "node:test";

import { npmrcValues, parseNpmrc } from "../redact/npmrc.ts";
import { repoInput } from "./checks.testutil.ts";
import { readNpmrc } from "./lockfile_support.ts";
import { fillNpmrc, npmrcCases, parserOrigin } from "./npmrc_cases.testutil.ts";

type Settings = Map<string, string>;

/** settingsOf is what a reader of lines sees: a later line replaces an earlier one. */
function settingsOf(
  lines: readonly { key: string; value: string }[],
): Settings {
  const out: Settings = new Map();
  for (const { key, value } of lines) {
    out.set(key, value);
  }
  return out;
}

/** differences names every key of the case that the reader got wrong, without a value. */
function differences(
  settings: Settings,
  want: Readonly<Record<string, string | null>>,
): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(want)) {
    const filled = value === null ? undefined : fillNpmrc(value, parserOrigin);
    if (settings.get(fillNpmrc(key, parserOrigin)) !== filled) {
      out.push(key);
    }
  }
  return out;
}

for (const c of npmrcCases) {
  const text = fillNpmrc(c.npmrc, parserOrigin);

  test(`parseNpmrc reads the case: ${c.name}`, () => {
    const got = settingsOf(
      parseNpmrc(text).map((l) => ({
        key: l.key.toString("latin1"),
        value: l.value.toString("latin1"),
      })),
    );
    assert.deepEqual(
      differences(got, c.settings),
      [],
      `case "${c.name}": keys read differently`,
    );
  });

  test(`readNpmrc, the reader of the lockfile Checks, reads the case: ${c.name}`, (t) => {
    const input = repoInput(t, { ".npmrc": text });
    const got = settingsOf(readNpmrc(input, input.snapshotDir));
    assert.deepEqual(
      differences(got, c.settings),
      [],
      `case "${c.name}": keys read differently`,
    );
  });

  test(`the redaction registers the secrets of the case: ${c.name}`, () => {
    const got = new Set(npmrcValues(text).map((v) => v.toString("latin1")));
    const want = new Set(c.secrets.map((s) => fillNpmrc(s, parserOrigin)));
    assert.equal(
      [...want].filter((s) => !got.has(s)).length,
      0,
      `case "${c.name}": a secret is not registered`,
    );
    assert.equal(
      [...got].filter((s) => !want.has(s)).length,
      0,
      `case "${c.name}": a value that is no secret of the case is registered`,
    );
  });
}
