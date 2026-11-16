// The one reader of JSON and YAML candidates (spec 19, finding
// P14): artifacts.structured, the targets of api.lint, the targets of
// schema.compile and schema.drift give the same answer for a byte order mark,
// comments, an empty file, a file over the size cap and invalid UTF-8.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { testdataProject } from "../cli/listchecks.testutil.ts";
import { projectContext, runCheck, tree } from "./checks.testutil.ts";
import { Input } from "./input.ts";
import { maxProjectFileBytes } from "./readcap.ts";
import { openAPITargets } from "./repo_targets.ts";
import { driftDiff } from "./schema_drift_results.ts";
import { Turns } from "./turns.ts";
import { schemaTargets } from "./schema_compile.ts";
import { withoutBOM } from "../gocompat/utf8.ts";
import { jsonKind } from "./json_kind.ts";
import { readStructuredBytes, structuredText } from "./structured_file.ts";

const doc =
  '{"$schema":"http://json-schema.org/draft-07/schema#","openapi":"3.0.3","paths":{},"title":"T"}';
const bomBytes = [0xef, 0xbb, 0xbf];

function bytes(...parts: (string | number[] | Uint8Array)[]): Uint8Array {
  return Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p))),
  );
}

/** What each of the four callers says about one file. */
interface Answers {
  /** structured: artifacts.structured reports the file as invalid. */
  structured: "valid" | "invalid" | "too large";
  api: "target" | "no target" | "too large";
  schema: "target" | "no target" | "too large";
  /** drift: schema.drift compares the file as parsed JSON, or as bytes. */
  drift: "json" | "bytes" | "too large";
}

async function answersFor(
  t: TestContext,
  rel: string,
  content: Uint8Array,
): Promise<Answers> {
  const proj = tree(t, { "package.json": '{"name":"x"}', [rel]: content });
  const res = await runCheck(
    "artifacts.structured",
    new Input({
      project: proj,
      context: projectContext(proj),
      originalPath: proj.root,
      snapshotDir: proj.root,
    }),
  );
  const structured = (res.limitations ?? []).some(
    (l) => l.reason_code === "files_too_large_to_read",
  )
    ? "too large"
    : (res.findings ?? []).some((f) => f.locations[0]?.path === rel)
      ? "invalid"
      : "valid";

  const tooLarge: string[] = [];
  const api = openAPITargets(proj, [], tooLarge).some((a) => a.path === rel)
    ? "target"
    : tooLarge.includes(rel)
      ? "too large"
      : "no target";

  const [targets, , , tooLargeSchemas] = schemaTargets(proj);
  const schema = targets.some((s) => s.path === rel)
    ? "target"
    : tooLargeSchemas.includes(rel)
      ? "too large"
      : "no target";

  const read = readStructuredBytes(proj.root, rel);
  let drift: Answers["drift"] = "too large";
  if (read instanceof Uint8Array) {
    // The generator left the same text with one more line break: no drift
    // is told only when both count as JSON.
    const [, differs] = await driftDiff(
      rel,
      read,
      bytes(read, "\n"),
      new Turns(new AbortController().signal),
    );
    drift = differs ? "bytes" : "json";
  } else if (read.kind !== "too_large") {
    assert.fail(`unexpected read answer ${read.kind}`);
  }
  return { structured, api, schema, drift };
}

const plain: Answers = {
  structured: "valid",
  api: "target",
  schema: "target",
  drift: "json",
};
const notJSON: Answers = {
  structured: "invalid",
  api: "no target",
  schema: "no target",
  drift: "bytes",
};

const rows: [string, () => Uint8Array, Answers][] = [
  ["a trailing comma", () => bytes(doc.slice(0, -1), ",}"), notJSON],
  ["plain JSON", () => bytes(doc), plain],
  ["a byte order mark", () => bytes(bomBytes, doc), plain],
  [
    "invalid UTF-8 inside a string",
    () => bytes(doc.replace('"T"}', '"'), [0xff], '"}'),
    plain,
  ],
  ["a comment", () => bytes("// c\n", doc), notJSON],
  [
    "a byte order mark and a comment",
    () => bytes(bomBytes, "// c\n", doc),
    notJSON,
  ],
  ["an empty file", () => bytes(""), notJSON],
  ["only a byte order mark", () => bytes(bomBytes), notJSON],
  [
    "a file over the size cap",
    () =>
      bytes(
        doc.slice(0, -1),
        ',"pad":"',
        "x".repeat(maxProjectFileBytes),
        '"}',
      ),
    {
      structured: "too large",
      api: "too large",
      schema: "too large",
      drift: "too large",
    },
  ],
];

for (const [name, content, want] of rows) {
  test(`all four callers agree on ${name}`, async (t) => {
    assert.deepEqual(await answersFor(t, "x.json", content()), want);
  });
}

test("YAML: a byte order mark changes no answer, invalid UTF-8 is an error that names the file", async (t) => {
  const yamlDoc = "openapi: 3.0.3\ninfo:\n  title: T\n";
  const run = async (content: Uint8Array) => {
    const a = await answersFor(t, "x.yaml", content);
    return [a.structured, a.api];
  };
  assert.deepEqual(await run(bytes(yamlDoc)), ["valid", "target"]);
  assert.deepEqual(await run(bytes(bomBytes, yamlDoc)), ["valid", "target"]);
  assert.deepEqual(await run(bytes(yamlDoc, "x: ", [0xff], "\n")), [
    "invalid",
    "target",
  ]);
  assert.deepEqual(await run(bytes("")), ["valid", "no target"]);
});

test("structuredText names what the text is", () => {
  const kinds = (rel: string, content: Uint8Array) =>
    structuredText(rel, content).kind;
  assert.equal(kinds("a.json", bytes(doc)), "json");
  assert.equal(kinds("a.json", bytes(bomBytes, doc)), "json");
  assert.equal(kinds("a.json", bytes("// c\n", doc)), "jsonc");
  assert.equal(kinds("a.json", bytes(bomBytes, "/* c */", doc)), "jsonc");
  assert.equal(kinds("a.json", bytes('{"a": 1,}')), "none");
  assert.equal(kinds("a.json", bytes("")), "none");
  assert.equal(kinds("a.yaml", bytes("a: 1\n")), "yaml");
  assert.equal(kinds("a.yaml", bytes("")), "yaml");
  assert.equal(kinds("a.yaml", bytes("a: [1\n")), "none");
  assert.equal(structuredText("a.json", bytes(bomBytes, doc)).hadBOM, true);
  assert.equal(structuredText("a.json", bytes(doc)).hadBOM, false);
});

test("the mark is removed once and only at the start", () => {
  assert.deepEqual(
    [...withoutBOM(bytes(bomBytes, bomBytes, "a"))],
    [...bomBytes, 0x61],
  );
  assert.equal(jsonKind("a.json", bytes(bomBytes, bomBytes, "1")).kind, "none");
  assert.deepEqual([...jsonKind("a.json", bytes(bomBytes, "1")).body], [0x31]);
});

test("a file over the cap is not read", (t) => {
  const proj = tree(t, { "big.json": bytes("[", "1,".repeat(8), "1]") });
  assert.deepEqual(readStructuredBytes(proj.root, "big.json", 4), {
    kind: "too_large",
  });
  assert.deepEqual(readStructuredBytes(proj.root, "gone.json"), {
    kind: "unreadable",
    message: "no such file or directory",
  });
});

/** jsonFiles lists the JSON files of a folder, with "/" separators. */
function jsonFiles(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) {
      out.push(...jsonFiles(root, path));
    } else if (/\.jsonc?$/.test(e.name) && path !== "package.json") {
      out.push(path);
    }
  }
  return out;
}

test("on the test project with broken structured files, every file gets the answer of jsonKind from all four callers, with and without a byte order mark", async (t) => {
  const root = testdataProject("broken-structured-files");
  const files = jsonFiles(root);
  assert.ok(files.length >= 8, files.join(", "));
  for (const rel of files) {
    const content = readFileSync(join(root, rel));
    const kind = jsonKind(rel, content);
    // artifacts.structured judges by what the name allows, the targets of
    // api.lint and schema.compile and the comparison of schema.drift by strict
    // JSON; none of the files is an OpenAPI description or a schema.
    const want: Answers = {
      structured: kind.parses ? "valid" : "invalid",
      api: "no target",
      schema: "no target",
      drift: kind.kind === "json" ? "json" : "bytes",
    };
    assert.deepEqual(await answersFor(t, rel, content), want, rel);
    assert.deepEqual(
      await answersFor(t, rel, bytes(bomBytes, content)),
      want,
      `${rel} with a byte order mark`,
    );
  }
});
