// README's "Selecting Checks" lists the Checks that run package.install first
// (spec 22, finding E12). The list is read from the README and compared with
// what the plan does on projects that make every such Check apply, so a Check
// that gains or loses the install shows up here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { test } from "node:test";

import "../checks/all.ts";
import { catalog, Implemented } from "../checks/catalog.ts";
import { resolve } from "../checks/selection.ts";
import { discover } from "../discovery/discovery.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { plan } from "./plan.ts";
import { plannedPrerequisites } from "./prerequisites.ts";

const root = resolvePath(import.meta.dirname, "..", "..");

// readmeList reads the Check IDs of the bullet that follows the line "Checks
// that need the install:" in README.md.
function readmeList(): string[] {
  const text = readFileSync(resolvePath(root, "README.md"), "utf8");
  const start = text.indexOf("Checks that run `package.install` first:");
  assert.ok(start >= 0, "README names no Checks that run package.install");
  const end = text.indexOf("\n\n", start);
  const para = text.slice(start, end < 0 ? text.length : end);
  return [...para.matchAll(/`([a-z]+\.[a-z-]+)`/g)]
    .map((m) => m[1] ?? "")
    .filter((id) => id !== "package.install");
}

test("the Checks README lists as running package.install first are the ones the plan runs it for", () => {
  // A project with a lockfile and tests, one without a lockfile, where the
  // Checks of the registry data need the install as well, one with a generator
  // script and one with a Biome project.
  const withInstall = new Set<string>();
  for (const name of [
    "clean-mocha",
    "no-lockfile",
    "schema-drift",
    "project-biome",
  ]) {
    const proj = discover(resolvePath(root, "testdata", "projects", name));
    for (const e of catalog()) {
      if (e.status !== Implemented) {
        continue;
      }
      const all = plan(proj, resolve(catalog(), [e.id], []));
      if (plannedPrerequisites(all).includes("package.install")) {
        withInstall.add(e.id);
      }
    }
  }
  assert.deepEqual(readmeList(), sortStrings([...withInstall]));
});
