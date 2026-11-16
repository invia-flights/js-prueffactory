// A module of a Check (a file of this folder that calls register) does not
// import another module of a Check for a helper, a constant or a function. A
// helper that two Checks share lives in a module of its own, so that a
// contributor finds it without knowing which Check was written first. The one
// thing a Check module may take from another is the type of its result.
//
// The scan reads the sources. Imports that existed when the rule was added
// and have not moved yet are listed in `notYetMoved`; the list only shrinks:
// a new import of one Check module by another fails the test, and so does an
// entry whose import is gone, so the list cannot keep a stale line.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const folder = dirname(fileURLToPath(import.meta.url));

/**
 * notYetMoved are "importer -> imported" pairs the rule does not reach yet.
 * Each group is a family of Checks whose shared helpers still live in the
 * module of one of them; they belong in a module of their own, as the ESLint
 * helpers (eslint_hits.ts, eslint_json.ts) and those of package.install
 * (install_support.ts) already do.
 */
const notYetMoved = new Set<string>([
  // The tsc program that types.javascript sets up and that types.strictness
  // and lint.typed run on.
  "lint_typed.ts -> types_javascript.ts",
  "lint_typed.ts -> types_strictness.ts",
  "types_strictness.ts -> types_javascript.ts",
  // The Suite runs and their coverage, flaky and warning readers.
  "runtime_unhandled_rejections.ts -> tests_coverage.ts",
  "runtime_unhandled_rejections.ts -> tests_existing.ts",
  "runtime_unhandled_rejections.ts -> tests_flaky.ts",
  "runtime_warnings.ts -> tests_coverage.ts",
  "runtime_warnings.ts -> tests_existing.ts",
  "tests_coverage.ts -> tests_existing.ts",
  "tests_existing.ts -> tests_coverage.ts",
  "tests_flaky.ts -> tests_coverage.ts",
  "tests_flaky.ts -> tests_existing.ts",
  // The tool containers of the quality Checks.
  "clones.ts -> quality_unused.ts",
  "modules_cycles.ts -> quality_unused.ts",
  "quality_suppressions.ts -> quality_size.ts",
  // Single helpers of one Check used by another.
  "api_lint.ts -> artifacts_structured.ts",
  "artifacts_structured.ts -> syntax_parse.ts",
  "repository_kubernetes.ts -> repository_helm.ts",
  "sbom_generate.ts -> security_dependencies.ts",
]);

/** sourcesOf reads the non-test sources of the Checks folder by file name. */
function sourcesOf(): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(folder)) {
    if (
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".testutil.ts")
    ) {
      out.set(name, readFileSync(join(folder, name), "utf8"));
    }
  }
  return out;
}

/** isCheckModule says whether a source registers a Check. */
function isCheckModule(source: string): boolean {
  return /^register\(/m.test(source);
}

/**
 * importsOf lists the modules of the folder a source imports or re-exports
 * from, with whether anything but types comes from them.
 */
function importsOf(source: string): { target: string; valueImport: boolean }[] {
  const out: { target: string; valueImport: boolean }[] = [];
  const re = /^(?:import|export)([^;"]*)from "\.\/([A-Za-z0-9_]+\.ts)";/gm;
  for (const m of source.matchAll(re)) {
    const body = (m[1] ?? "").trim();
    const typeOnly = body.startsWith("type ");
    const specifiers = body.replace(/[{}]/g, "").split(",");
    const allTypes = specifiers
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .every((s) => s.startsWith("type "));
    out.push({ target: m[2] ?? "", valueImport: !(typeOnly || allTypes) });
  }
  return out;
}

/** crossImports lists "importer -> imported" for every value import between two Check modules. */
export function crossImports(sources: Map<string, string>): string[] {
  const checkModules = new Set(
    [...sources].filter(([, s]) => isCheckModule(s)).map(([name]) => name),
  );
  const out: string[] = [];
  for (const [name, source] of sources) {
    if (!checkModules.has(name)) {
      continue;
    }
    for (const { target, valueImport } of importsOf(source)) {
      if (valueImport && target !== name && checkModules.has(target)) {
        out.push(`${name} -> ${target}`);
      }
    }
  }
  return [...new Set(out)].sort();
}

test("a Check module imports no other Check module for anything but its result type", () => {
  const found = crossImports(sourcesOf());
  const fresh = found.filter((pair) => !notYetMoved.has(pair));
  assert.deepEqual(
    fresh,
    [],
    "move what these import into a module of its own, which every Check imports",
  );
  const stale = [...notYetMoved].filter((pair) => !found.includes(pair));
  assert.deepEqual(stale, [], "these imports are gone: drop their lines");
});

test("the scan finds an import of a helper of another Check, and lets a type and a plain module pass", () => {
  const sources = new Map<string, string>([
    ["first.ts", 'export function helper(): void {}\nregister("a", {});\n'],
    ["second.ts", 'import { helper } from "./first.ts";\nregister("b", {});\n'],
    [
      "typed.ts",
      'import type { Result } from "./first.ts";\nimport { type A, type B } from "./first.ts";\nregister("c", {});\n',
    ],
    [
      "mixed.ts",
      'import {\n  type A,\n  helper,\n} from "./first.ts";\nregister("d", {});\n',
    ],
    ["plain.ts", "export const x = 1;\n"],
    ["user.ts", 'import { x } from "./plain.ts";\nregister("e", {});\n'],
    [
      "reexport.ts",
      'export { helper } from "./first.ts";\nregister("f", {});\n',
    ],
    ["not_a_check.ts", 'import { helper } from "./first.ts";\n'],
  ]);

  assert.deepEqual(crossImports(sources), [
    "mixed.ts -> first.ts",
    "reexport.ts -> first.ts",
    "second.ts -> first.ts",
  ]);
});
