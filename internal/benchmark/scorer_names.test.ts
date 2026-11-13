// Seam B without Docker: the names the scorer selects on are defined once, in
// internal/checks/names.ts, and both the Check that emits a name and the
// scorer use that constant. The scorer picks Findings by rule ID and Evidence
// kind and Metrics by name. When each is a string literal on both sides,
// renaming one in a Check leaves the scorer selecting nothing, and the part
// scores 100 until a Docker test happens to notice. names.ts imports nothing,
// so the scorer needs no Check module (a Check module registers itself and
// reads its helper files when it is loaded) to know a string.
//
// The list below is the contract: every name the scorer selects on, which
// are also what a Report shows. Changing one is a deliberate act that edits
// this list too. Adding a selection to the scorer means adding its name here.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const checksDir = fileURLToPath(new URL("../checks/", import.meta.url));
const scorerDir = fileURLToPath(new URL("./", import.meta.url));

type Use =
  "rule" | "evidence kind" | "metric" | "metric prefix" | "metric name part";

// prettier-ignore
const selected: readonly (readonly [Use, string])[] = [
  ["rule", "test-runner-not-installed"],
  ["rule", "test-file-load-failed"],
  ["rule", "lockfile-missing"],
  ["rule", "helm.template"],
  ["rule", "kubernetes.invalid"],
  ["rule", "gitlab-ci.schema"],
  ["rule", "gitlab-ci.yaml"],
  ["rule", "flaky-test"],
  ["rule", "schema-drift.changed"],
  ["rule", "json-with-comments"],
  ["rule", "mocha/no-exclusive-tests"],
  ["rule", "circular-import"],
  ["rule", "unused-file"],
  ["rule", "unused-export"],
  ["rule", "unused-type"],
  ["rule", "unused-dependency"],
  ["rule", "unused-dev-dependency"],
  ["rule", "unused-optional-peer-dependency"],
  ["evidence kind", "advisory_severity"],
  ["evidence kind", "dependency_scope"],
  ["metric", "type_coverage_percent"],
  ["metric", "type_coverage_identifiers"],
  ["metric", "strict_gap_errors"],
  ["metric", "install_scripts"],
  ["metric", "lines.source_code:javascript_typescript"],
  ["metric", "deprecated_prod"],
  ["metric", "deprecated_dev"],
  ["metric", "libyears_total"],
  ["metric", "majors_behind"],
  ["metric prefix", "license:"],
  ["metric name part", "none_in_lockfile"],
  ["metric prefix", "functions_above_"],
  ["metric prefix", "duplication_percent_"],
];

interface Source {
  readonly file: string;
  readonly sf: ts.SourceFile;
}

function sourcesIn(dir: string): Source[] {
  return readdirSync(dir)
    .filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".test.ts") &&
        !f.endsWith(".testutil.ts"),
    )
    .sort()
    .map((f) => {
      const text = readFileSync(join(dir, f), "utf8");
      return {
        file: f,
        sf: ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true),
      };
    });
}

const checkSources = sourcesIn(checksDir);
const scorerSources = sourcesIn(scorerDir);

/** quotedAs lists the string literals of a source whose text is name. */
function literalsOf(src: Source, name: string): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if (
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
      n.text === name
    ) {
      found.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(src.sf);
  return found;
}

/** exportsOf lists the exported constants of a source that are the string name. */
function declarationsOf(src: Source, name: string): ts.VariableDeclaration[] {
  const found: ts.VariableDeclaration[] = [];
  for (const st of src.sf.statements) {
    if (
      !ts.isVariableStatement(st) ||
      !st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      continue;
    }
    for (const d of st.declarationList.declarations) {
      if (
        ts.isIdentifier(d.name) &&
        d.initializer !== undefined &&
        (ts.isStringLiteral(d.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(d.initializer)) &&
        d.initializer.text === name
      ) {
        found.push(d);
      }
    }
  }
  return found;
}

/**
 * usesOf counts where a source uses the constant ident: every identifier of
 * that name except its declaration and the import and export lists that only
 * carry it from one module to another.
 */
function usesOf(src: Source, ident: string): number {
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return;
    }
    if (
      ts.isIdentifier(node) &&
      node.text === ident &&
      !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
    ) {
      n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(src.sf);
  return n;
}

/**
 * isIndicatorID says a literal is the ID of a side indicator, the first
 * argument of its row. Several IDs equal the name of the Metric they show,
 * and an ID is a name of the Report, not one the scorer selects on.
 */
function isIndicatorID(n: ts.Node): boolean {
  const call = n.parent;
  return (
    ts.isCallExpression(call) &&
    call.arguments[0] === n &&
    ts.isIdentifier(call.expression) &&
    (call.expression.text === "valueRow" ||
      call.expression.text === "metricRow")
  );
}

/** importedFromChecks lists the identifiers the scorer imports from the modules of internal/checks, by module. */
function importedFromChecks(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const src of scorerSources) {
    for (const st of src.sf.statements) {
      if (
        !ts.isImportDeclaration(st) ||
        !ts.isStringLiteral(st.moduleSpecifier) ||
        !st.moduleSpecifier.text.startsWith("../checks/")
      ) {
        continue;
      }
      const mod = st.moduleSpecifier.text.slice("../checks/".length);
      const names = out.get(mod) ?? new Set<string>();
      const bindings = st.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          names.add((el.propertyName ?? el.name).text);
        }
      }
      out.set(mod, names);
    }
  }
  return out;
}

const namesModule = "names.ts";

describe("names.ts defines the names the scorer selects on and depends on nothing", () => {
  const names = checkSources.find((s) => s.file === namesModule);

  test("it exists, imports and re-exports nothing, and holds only exported string constants", () => {
    assert.ok(names !== undefined, `internal/checks/${namesModule} is missing`);
    for (const st of names.sf.statements) {
      assert.ok(
        !ts.isImportDeclaration(st) && !ts.isExportDeclaration(st),
        `names.ts must not import or re-export: ${st.getText(names.sf)}`,
      );
      assert.ok(
        ts.isVariableStatement(st) &&
          st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ===
            true &&
          (st.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
          st.declarationList.declarations.every(
            (d) =>
              d.initializer !== undefined && ts.isStringLiteral(d.initializer),
          ),
        `names.ts holds only exported string constants: ${st.getText(names.sf)}`,
      );
    }
  });

  test("the scorer imports nothing from internal/checks but names.ts", () => {
    assert.deepEqual(
      [...importedFromChecks().keys()],
      [namesModule],
      "a scorer module imports a Check module",
    );
  });
});

describe("the names the scorer selects on come from names.ts, and the Check that emits them uses the constant", () => {
  const imports = importedFromChecks();

  for (const [use, name] of selected) {
    describe(`${use} ${JSON.stringify(name)}`, () => {
      const owners = checkSources.flatMap((src) =>
        declarationsOf(src, name).map((d) => ({ src, d })),
      );

      test("is an exported constant of names.ts and of no other module of internal/checks", () => {
        assert.deepEqual(
          owners.map((o) => o.src.file),
          [namesModule],
          "the modules of internal/checks that export a constant with this value; want names.ts only",
        );
      });

      const owner = owners[0];
      if (owner === undefined) {
        return;
      }
      const ident = (owner.d.name as ts.Identifier).text;

      test("is imported by the scorer, which holds no literal of it", () => {
        assert.ok(
          imports.get(namesModule)?.has(ident) === true,
          `no scorer module imports ${ident} from ${namesModule}`,
        );
        for (const s of scorerSources) {
          assert.deepEqual(
            literalsOf(s, name)
              .filter((n) => !isIndicatorID(n))
              .map((n) => n.getText(s.sf)),
            [],
            `${s.file} holds the literal; import ${ident} instead`,
          );
        }
      });

      test("is emitted by its Check through the constant, never through a second literal", () => {
        const uses = checkSources
          .filter((s) => s.file !== namesModule)
          .reduce((n, s) => n + usesOf(s, ident), 0);
        assert.ok(
          uses > 0,
          `${ident} is defined in ${owner.src.file} and no Check module uses it, so no code path emits it`,
        );
        for (const s of checkSources) {
          const lits: ts.Node[] = literalsOf(s, name).filter(
            (n) => s !== owner.src || n !== owner.d.initializer,
          );
          assert.deepEqual(
            lits.map((n) => n.getText(s.sf)),
            [],
            `${s.file} holds a second literal; use ${ident}`,
          );
        }
      });
    });
  }
});
