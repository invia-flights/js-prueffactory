// The one reader of package.json (spec 25, ticket 02, finding G6): one table
// holds the cases of the four readers it replaced (the one that took 16 MiB
// and refused a byte order mark, the one that stopped at 1 MiB and refused
// links, the one that trimmed the mark and followed links, and the one that
// allowed comments) and says, for each, what spec 19 decided.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { errNotRegular, errTooLarge } from "../checks/readcap.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { readManifest, type ManifestRead } from "./manifest.ts";

const bom = "﻿";
const object = '{"name":"x","scripts":{"test":"mocha"}}';
const maxBytes = 16 << 20;

interface Case {
  readonly name: string;
  /** files are written below the Snapshot root; a Uint8Array is a binary file. */
  readonly files: Record<string, string>;
  /** links are made below the root: path -> target (relative to the link). */
  readonly links?: Record<string, string>;
  /** outside is a file written outside the root that a link may name. */
  readonly outside?: string;
  readonly folder?: string;
  /** want is "ok" with the text read, or the cause. */
  readonly want: { ok: string } | { cause: string };
}

const cases: readonly Case[] = [
  {
    name: "a plain object",
    files: { "package.json": object },
    want: { ok: object },
  },
  {
    name: "a byte order mark is removed",
    files: { "package.json": bom + object },
    want: { ok: object },
  },
  {
    name: "white space round the object",
    files: { "package.json": ` \r\n\t${object}\n` },
    want: { ok: ` \r\n\t${object}\n` },
  },
  {
    name: "a comment is not strict JSON",
    files: { "package.json": '{"name":"x" /* why */}' },
    want: { cause: "not_json" },
  },
  {
    name: "a line comment is not strict JSON",
    files: { "package.json": '{\n// why\n"name":"x"}' },
    want: { cause: "not_json" },
  },
  {
    name: "a trailing comma is not strict JSON",
    files: { "package.json": '{"name":"x",}' },
    want: { cause: "not_json" },
  },
  {
    name: "a file that is not JSON",
    files: { "package.json": "name: x\n" },
    want: { cause: "not_json" },
  },
  {
    name: "an empty file",
    files: { "package.json": "" },
    want: { cause: "not_json" },
  },
  {
    name: "a manifest that is an array",
    files: { "package.json": "[]" },
    want: { cause: "not_json" },
  },
  {
    name: "a manifest that is null",
    files: { "package.json": "null" },
    want: { cause: "not_json" },
  },
  {
    name: "a manifest that is a string",
    files: { "package.json": '"x"' },
    want: { cause: "not_json" },
  },
  {
    name: "text after the object",
    files: { "package.json": object + " x" },
    want: { cause: "not_json" },
  },
  {
    name: "an object nested deeper than 10,000 levels",
    files: {
      "package.json": `{"a":${"[".repeat(10_001)}${"]".repeat(10_001)}}`,
    },
    want: { cause: "not_json" },
  },
  {
    name: "a link to a file inside the project is followed",
    files: { "real.json": object },
    links: { "package.json": "real.json" },
    want: { ok: object },
  },
  {
    name: "a link to a file outside the project is refused",
    files: {},
    outside: object,
    links: { "package.json": "OUTSIDE" },
    want: { cause: "link_outside_project" },
  },
  {
    name: "a link to nothing is not readable",
    files: {},
    links: { "package.json": "missing.json" },
    want: { cause: "not_readable" },
  },
  {
    name: "a folder is not readable",
    files: { "package.json/inner.txt": "x" },
    want: { cause: "not_readable" },
  },
  {
    name: "no package.json is not readable",
    files: { "other.json": object },
    want: { cause: "not_readable" },
  },
  {
    name: "the manifest of a folder below the root",
    files: { "packages/a/package.json": bom + object },
    folder: "packages/a",
    want: { ok: object },
  },
];

function describeRead(r: ManifestRead): { ok: string } | { cause: string } {
  return r.kind === "ok"
    ? { ok: Buffer.from(r.data).toString("utf8") }
    : { cause: r.cause };
}

for (const c of cases) {
  test(`readManifest: ${c.name}`, (t) => {
    const parent = tempDir(t);
    const root = join(parent, "project");
    mkdirSync(root);
    for (const [path, text] of Object.entries(c.files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    if (c.outside !== undefined) {
      writeFileSync(join(parent, "outside.json"), c.outside);
    }
    for (const [path, target] of Object.entries(c.links ?? {})) {
      symlinkSync(
        target === "OUTSIDE" ? join(parent, "outside.json") : target,
        join(root, path),
      );
    }

    assert.deepEqual(describeRead(readManifest(root, c.folder ?? ".")), c.want);
  });
}

test("readManifest: a file over 16 MiB is too large and one of exactly 16 MiB is read", (t) => {
  const root = tempDir(t);
  const pad = (n: number): string => `{"x":"${"a".repeat(n - 8)}"}`;
  writeFileSync(join(root, "package.json"), pad(maxBytes));
  const exact = readManifest(root, ".");
  assert.equal(exact.kind, "ok");

  writeFileSync(join(root, "package.json"), pad(maxBytes + 1));
  const over = readManifest(root, ".");
  assert.ok(over.kind === "unreadable");
  assert.equal(over.cause, "too_large");
});

test("readManifest: an unreadable manifest carries what a Check needs to say why", (t) => {
  const root = tempDir(t);

  // Not readable: the error that the capped reader gives for the same file.
  mkdirSync(join(root, "package.json"));
  const folder = readManifest(root, ".");
  assert.ok(folder.kind === "unreadable" && folder.cause === "not_readable");
  assert.equal("error" in folder && folder.error, errNotRegular);

  const none = tempDir(t);
  const missing = readManifest(none, ".");
  assert.ok(missing.kind === "unreadable" && missing.cause === "not_readable");
  assert.ok("error" in missing);
  assert.match(missing.error.message, /no such file or directory/);

  // Too large.
  const big = tempDir(t);
  writeFileSync(join(big, "package.json"), " ".repeat(maxBytes + 1));
  const large = readManifest(big, ".");
  assert.ok(large.kind === "unreadable" && large.cause === "too_large");
  assert.equal("error" in large && large.error, errTooLarge);

  // Not JSON: the text, without the mark, for the parser that says where.
  const text = tempDir(t);
  writeFileSync(join(text, "package.json"), bom + "{");
  const broken = readManifest(text, ".");
  assert.ok(broken.kind === "unreadable" && broken.cause === "not_json");
  assert.ok("data" in broken);
  assert.equal(Buffer.from(broken.data).toString("utf8"), "{");
});
