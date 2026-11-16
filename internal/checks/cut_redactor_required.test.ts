// A new Check cannot cut text without the Run's Redactor (spec 21, ticket 08):
// the helpers that shorten text of a tool or of the project live in
// cut_redacted.ts and take the Redactor. This test reads the sources of the
// Checks and the engine and fails for an exported function that shortens text
// and takes none, and for a module that cuts text on its own.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const folders = [here, join(here, "..", "engine")];

// The words of the name of a function that shortens text, as the helpers are
// named: cutBytes, shortenText, redactedTail, lastBytes, oneLine ...
const shortenWords = new Set([
  "cut",
  "shorten",
  "tail",
  "truncate",
  "clip",
  "head",
  "around",
  "excerpt",
  "snippet",
  "ellipsis",
  "preview",
  "bytes",
]);

function shortens(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[ _]+/);
  const oneLine = words.some((w, i) => w === "one" && words[i + 1] === "line");
  return oneLine || words.some((w) => shortenWords.has(w));
}

// Exported functions of these modules shorten no text: cutList shortens a
// list of names, which holds no tool output, and outputCut says whether a
// container's output was cut by the driver, readStructuredBytes reads a file
// and returns all its bytes or says why it did not, dockerfileHead reads the
// first bytes of a file and returns a word for what its first instruction is.
// cutFindings and cutLocations keep the first items of a list of Findings or
// locations and cut no text.
const exempt = new Set([
  "cutFindings",
  "cutLocations",
  "cutList",
  "outputCut",
  "readStructuredBytes",
  "dockerfileHead",
]);

function sources(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  for (const dir of folders) {
    for (const name of readdirSync(dir)) {
      if (
        !name.endsWith(".ts") ||
        name.endsWith(".test.ts") ||
        name.endsWith(".testutil.ts")
      ) {
        continue;
      }
      const path = join(dir, name);
      out.push({ path, text: readFileSync(path, "utf8") });
    }
  }
  return out;
}

// exportedFunctions are the exports that are functions, with their parameter
// lists. The sources are formatted by Prettier, so the list ends at the first
// line that holds only the closing parenthesis, or at the first ") {" or "): ".
function exportedFunctions(text: string): { name: string; params: string }[] {
  const out: { name: string; params: string }[] = [];
  const head = /^export (?:async )?function ([A-Za-z0-9_]+)\(/gm;
  for (let m = head.exec(text); m !== null; m = head.exec(text)) {
    let depth = 1;
    let i = head.lastIndex;
    for (; i < text.length && depth > 0; i++) {
      const c = text[i];
      if (c === "(") {
        depth++;
      } else if (c === ")") {
        depth--;
      }
    }
    out.push({
      name: m[1] ?? "",
      params: text.slice(head.lastIndex, i - 1),
    });
  }
  const arrows = /^export const ([A-Za-z0-9_]+) = (?:async )?\(([^)]*)\)/gm;
  for (let m = arrows.exec(text); m !== null; m = arrows.exec(text)) {
    out.push({ name: m[1] ?? "", params: m[2] ?? "" });
  }
  return out;
}

test("an exported function of a Check or of the engine that shortens text takes the Run's Redactor", () => {
  const without: string[] = [];
  let seen = 0;
  for (const { path, text } of sources()) {
    for (const f of exportedFunctions(text)) {
      if (!shortens(f.name) || exempt.has(f.name)) {
        continue;
      }
      seen++;
      if (!/redactor/i.test(f.params)) {
        without.push(`${path}: ${f.name}(${f.params.replace(/\s+/g, " ")})`);
      }
    }
  }
  assert.ok(seen >= 8, `the scan found only ${String(seen)} functions`);
  assert.deepEqual(without, []);
});

test("no module of the Checks or the engine cuts text on its own", () => {
  // The cut of the first or the last bytes of a text is in cut_redacted.ts;
  // trusted_text.ts cuts after it has redacted what it changed.
  const own = new Set(["cut_redacted.ts", "trusted_text.ts"]);
  const cutters: string[] = [];
  for (const { path, text } of sources()) {
    if (own.has(path.slice(path.lastIndexOf("/") + 1))) {
      continue;
    }
    if (
      /\bcutUTF8\b|from "\.\/cut_text\.ts"[^;]*\b(?:cutBytes|shorten|tail|lastBytes)\b/.test(
        text,
      )
    ) {
      cutters.push(path);
    }
  }
  assert.deepEqual(cutters, []);
});

// bufferTailCuts are the places in a source that keep the end of a buffer or a
// byte string with `.subarray(x.length - n)` and do not redact what they cut:
// no `redacted(` or `redactor.` call in the 800 characters before the cut. The
// first bytes of a stream are cut by the Docker wrapper's cap and by finalize,
// which redact first; the end of a text is cut by the Check, and a secret that
// the cut splits would leave its tail readable at the start of the kept text.
function bufferTailCuts(text: string): number[] {
  const at: number[] = [];
  const cut = /\.subarray\(\s*[A-Za-z0-9_.]+\.length\s*-/g;
  for (let m = cut.exec(text); m !== null; m = cut.exec(text)) {
    const before = text.slice(Math.max(0, m.index - 800), m.index);
    if (!/\bredacted[A-Za-z]*\(|\bredactor\./.test(before)) {
      at.push(m.index);
    }
  }
  return at;
}

test("no module of the Checks or the engine keeps the end of a buffer without redacting it first", () => {
  const cutters: string[] = [];
  for (const { path, text } of sources()) {
    if (path.endsWith("cut_redacted.ts")) {
      continue;
    }
    if (bufferTailCuts(text).length > 0) {
      cutters.push(path);
    }
  }
  assert.deepEqual(cutters, []);
});

test("the guard sees the cut of the end of a buffer that no redaction came before", () => {
  const bare =
    "const content = Buffer.concat([a, b]);\n" +
    "if (content.length > max) {\n  content = content.subarray(content.length - max);\n}\n";
  assert.equal(bufferTailCuts(bare).length, 1);
  const safe =
    "const [hidden] = redactor.bytes(content);\n" +
    "const kept = hidden.subarray(hidden.length - max);\n";
  assert.deepEqual(bufferTailCuts(safe), []);
});

test("the guard sees an exported function without a Redactor", () => {
  const found = exportedFunctions(
    "export function shortenText(s: string, n: number): string {\n  return s;\n}\n" +
      "export function redactedTail(\n  redactor: Redactor,\n  s: string,\n): string {\n  return s;\n}\n",
  );
  assert.deepEqual(
    found.map((f) => [f.name, /redactor/i.test(f.params)]),
    [
      ["shortenText", false],
      ["redactedTail", true],
    ],
  );
});
