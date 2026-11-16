// Spec 25, ticket 18 (finding D15): an error text of the Docker wrapper says
// what failed in words, never with the name of a docker command or a flag.
// This test reads the sources of the wrapper and fails for a text of an Error
// (`new Error(...)`, `new CliFailed(...)`, a subclass's `super(...)`) that holds `docker pull`,
// `docker volume rm` or a flag such as `--quiet`. The Seam A test
// internal/cli/docker_error_texts.test.ts shows the words a user reads.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import ts from "typescript";

// aCommand matches `docker pull`, `docker volume rm` and the like, and a
// flag. The program's own name ("the docker CLI", "docker: no output") is no
// command.
const aCommand = /\bdocker\s+(?:[a-z]|\0)|(?:^|\s)--[a-z]/;

/**
 * commandTexts returns "line: text" for every piece of text inside an Error
 * constructor of the source that holds a docker command or a flag.
 */
function commandTexts(name: string, source: string): string[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const texts = (node: ts.Node, line: number): void => {
    // A template is read as one text; the places of its values hold a NUL.
    let text: string | undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      text = node.text;
    } else if (ts.isTemplateExpression(node)) {
      text = node.head.text;
      for (const span of node.templateSpans) {
        text += "\0" + span.literal.text;
      }
    }
    if (text !== undefined && aCommand.test(text)) {
      found.push(`${String(line)}: ${text.replaceAll("\0", "${...}")}`);
    }
    ts.forEachChild(node, (c) => {
      texts(c, line);
    });
  };
  const visit = (node: ts.Node): void => {
    const isError =
      (ts.isNewExpression(node) &&
        /(?:Error|Failed)$/.test(node.expression.getText())) ||
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.SuperKeyword);
    if (isError) {
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      texts(node, line);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test("the rule finds a docker command and a flag in the text of an Error", () => {
  const source = [
    "throw new Error(`docker pull failed (exit ${code})`);",
    'throw new Error("docker volume rm --force failed");',
    "class E extends Error { constructor() { super(`pulling with --quiet`); } }",
    'const args = ["pull", "--quiet", ref];',
    'throw new Error("the docker CLI was not found on PATH");',
    "throw new Error(`pulling the image failed (exit ${code})`);",
    "throw new Error(`docker ${args[0]} failed`);",
  ].join("\n");
  assert.deepEqual(commandTexts("x.ts", source), [
    "1: docker pull failed (exit ${...})",
    "2: docker volume rm --force failed",
    "3: pulling with --quiet",
    "7: docker ${...} failed",
  ]);
});

test("no error text of the Docker wrapper names a docker command or a flag", () => {
  const dir = join(import.meta.dirname);
  const found: string[] = [];
  for (const e of readdirSync(dir)) {
    if (
      !e.endsWith(".ts") ||
      e.includes(".test.") ||
      e.includes(".testutil.")
    ) {
      continue;
    }
    for (const hit of commandTexts(e, readFileSync(join(dir, e), "utf8"))) {
      found.push(`${e}:${hit}`);
    }
  }
  assert.deepEqual(found, []);
});
