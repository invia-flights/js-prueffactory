// Spec 25, ticket 18 (finding D15): the toolset version covers the install
// recipe. A toolset volume is named after the version and reused by every Run
// that finds it complete, so a change to how the tools are installed (the
// `npm ci` line, the Helm download, the files and the environment of the
// install container) must give a new version and with it a new volume.
// Otherwise the old volume stays in use and the change reaches nobody.
//
// The test copies the sources of the tool into a scratch folder, changes one
// line of the recipe in the copy and asks the copy for its toolset version.
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
import { version } from "./all.ts";

const internal = join(import.meta.dirname, "..");

/** versionOf copies the sources, applies the edit and returns the copy's toolset version. */
function versionOf(
  t: TestContext,
  edit?: { file: string; from: string; to: string },
): string {
  const root = tempDir(t);
  const copy = join(root, "internal");
  mkdirSync(copy);
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  cpSync(internal, copy, {
    recursive: true,
    filter: (src) =>
      !/(\.test(util)?\.ts|[/\\]testdata|[/\\]node_modules)$/.test(src),
  });
  if (edit !== undefined) {
    const path = join(copy, edit.file);
    const text = readFileSync(path, "utf8");
    assert.ok(text.includes(edit.from), `${edit.file} has no ${edit.from}`);
    writeFileSync(path, text.replace(edit.from, edit.to));
  }
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { version } from ${JSON.stringify(join(copy, "toolset", "all.ts"))};\nprocess.stdout.write(version());`,
    ],
    { encoding: "utf8", cwd: root },
  );
  rmSync(root, { recursive: true, force: true });
  return out;
}

test("the toolset version of a copy of the sources is the version of the sources", (t) => {
  assert.equal(versionOf(t), version());
});

// Each case changes one line of the recipe, and the version must follow.
const recipe = "toolset/install_recipe.ts";
const edits: { name: string; file: string; from: string; to: string }[] = [
  {
    name: "the npm ci line",
    file: recipe,
    from: "npm ci --no-audit --no-fund",
    to: "npm ci --no-audit --no-fund --prefer-offline",
  },
  {
    name: "the flag of an install without lifecycle scripts",
    file: recipe,
    from: '" --ignore-scripts"',
    to: '" --ignore-scripts --foreground-scripts"',
  },
  {
    name: "the Helm download line",
    file: recipe,
    from: "--retry 3",
    to: "--retry 5",
  },
  {
    name: "the marker of a finished install",
    file: recipe,
    from: 'printf %s "$JSPF_TOOLSET_VERSION"',
    to: 'printf "%s\\n" "$JSPF_TOOLSET_VERSION"',
  },
  {
    name: "the environment of the install container",
    file: recipe,
    from: 'NPM_CONFIG_UPDATE_NOTIFIER: "false"',
    to: 'NPM_CONFIG_UPDATE_NOTIFIER: "true"',
  },
];

for (const e of edits) {
  test(`a change of ${e.name} of the install recipe gives another toolset version`, (t) => {
    const before = versionOf(t);
    const after = versionOf(t, e);
    assert.notEqual(after, before);
  });
}
