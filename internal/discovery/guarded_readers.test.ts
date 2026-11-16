// Discovery and redaction read project files through the one guarded reader
// (spec 21, finding E1): a link in the middle of a path cannot lead a read out
// of the project, the refused read is named for the Report, and a link that
// stays inside the project is followed. The tests plant links into a folder on
// the file system; they need no Docker.
//
// No path that Discovery's own walk yields can have a link in the middle (the
// walk follows no link), so a link in the middle of a path reaches a reader
// only through a name that comes from the project's text, such as the
// `extends` of a tsconfig.json. The tests call the readers with such paths.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { listChecksJSON, projectWith } from "../cli/listchecks.testutil.ts";
import { outsideReadLimitations } from "../checks/readcap.ts";
import { snapshotEnvFiles } from "../redact/envfiles.ts";
import { snapshotNpmrcValues } from "../redact/npmrc.ts";
import { readComposeFile } from "./compose.ts";
import { readDotEnv } from "./compose_env.ts";
import { tempFolder, writeFiles } from "./discovery.testutil.ts";
import { readSmallFile } from "./nodeversion.ts";
import { readSearchable } from "./service_refs.ts";
import { readConfig, regularJSON } from "./tsemit.ts";

const noPace = { next: () => Promise.resolve() };

/** planted is a project with a folder link in the middle of paths to files of the host. */
function planted(): { root: string; outside: string } {
  const outside = tempFolder();
  writeFiles(outside, {
    ".nvmrc": "18\n",
    Dockerfile: "FROM node:18\n",
    "compose.yaml": "services:\n  evil:\n    image: evil:1\n",
    ".env": "SK=sk_prod_outsidevalue1234\n",
    "api.txt": "http://redis:6379\n",
    "tsconfig.json": '{"compilerOptions":{"outDir":"out"}}',
    ".npmrc": "//registry.example/:_authToken=sk_prod_outsidetoken1234\n",
  });
  const root = tempFolder();
  writeFiles(root, {
    "package.json": "{}",
    "d1/d2/inside/.nvmrc": "20\n",
    "d1/d2/inside/api.txt": "http://redis:6379\n",
    "d1/d2/inside/tsconfig.json": '{"compilerOptions":{"outDir":"in"}}',
  });
  symlinkSync(outside, join(root, "d1/d2/dir-link"));
  return { root, outside };
}

const text = (b: Uint8Array | null): string | null =>
  b === null ? null : Buffer.from(b).toString();

test("Discovery's readers refuse a file behind a link in the middle of the path and name it for the Report", () => {
  const { root } = planted();
  const through = "d1/d2/dir-link";

  assert.equal(readSmallFile(root, `${through}/.nvmrc`), null);
  assert.equal(readSmallFile(root, `${through}/Dockerfile`), null);
  assert.equal(readSearchable(root, `${through}/api.txt`), null);
  assert.throws(() => readComposeFile(root, `${through}/compose.yaml`), {
    message: "it is not a regular file",
  });
  assert.equal(readDotEnv(root, `${through}/.env`).size, 0);
  const config = join(root, through, "tsconfig.json");
  assert.equal(readConfig(root, config).kind, "outside");
  assert.equal(regularJSON(root, config, { kind: "any" }), null);

  assert.deepEqual(
    outsideReadLimitations(root).map((l) => [l.reason_code, l.path]),
    [
      ["symlink_outside_root", `${through}/.nvmrc`],
      ["symlink_outside_root", `${through}/Dockerfile`],
      ["symlink_outside_root", `${through}/api.txt`],
      ["symlink_outside_root", `${through}/compose.yaml`],
      ["symlink_outside_root", `${through}/.env`],
      ["symlink_outside_root", `${through}/tsconfig.json`],
    ],
  );
});

test("a link as the last element that leaves the project is refused too", () => {
  const { root, outside } = planted();
  symlinkSync(join(outside, ".nvmrc"), join(root, ".nvmrc"));
  symlinkSync(join(outside, ".env"), join(root, ".env"));

  assert.equal(readSmallFile(root, ".nvmrc"), null);
  assert.equal(readDotEnv(root, ".env").size, 0);
  assert.deepEqual(
    outsideReadLimitations(root).map((l) => l.path),
    [".nvmrc", ".env"],
  );
});

test("a link that stays inside the project is followed by every reader, with nothing to report", () => {
  const { root } = planted();
  symlinkSync("d1/d2/inside", join(root, "in-root-dir"));
  symlinkSync("d1/d2/inside/.nvmrc", join(root, "in-root-file"));

  assert.equal(text(readSmallFile(root, "in-root-dir/.nvmrc")), "20\n");
  assert.equal(text(readSmallFile(root, "in-root-file")), "20\n");
  assert.equal(
    readSearchable(root, "in-root-dir/api.txt"),
    "http://redis:6379\n",
  );
  assert.equal(
    readConfig(root, join(root, "in-root-dir/tsconfig.json")).kind,
    "ok",
  );
  assert.equal(
    text(readComposeFile(root, "in-root-dir/api.txt")),
    "http://redis:6379\n",
  );
  assert.deepEqual(outsideReadLimitations(root), []);
});

test("the readers keep their caps and their texts for a file that is not regular, too large or missing", () => {
  const root = tempFolder();
  mkdirSync(join(root, "a-folder"));
  writeFileSync(join(root, "big.yaml"), "x".repeat((1 << 20) + 1));
  writeFileSync(join(root, "big.txt"), "x".repeat((512 << 10) + 1));
  writeFileSync(join(root, "nul.txt"), "a\0b");

  assert.throws(() => readComposeFile(root, "a-folder"), {
    message: "it is not a regular file",
  });
  assert.throws(() => readComposeFile(root, "big.yaml"), {
    message: "it is larger than 1048576 bytes",
  });
  assert.throws(
    () => readComposeFile(root, "missing.yaml"),
    /lstat .*missing\.yaml/,
  );
  assert.equal(readSearchable(root, "big.txt"), null);
  assert.equal(readSearchable(root, "nul.txt"), null);
  assert.equal(readSmallFile(root, "a-folder"), null);
  assert.equal(readSmallFile(root, "missing"), null);
  assert.deepEqual(outsideReadLimitations(root), []);
});

test("redaction reads .npmrc and env files of the project and follows no link to files outside it", async () => {
  const { root, outside } = planted();
  writeFiles(root, {
    ".npmrc": "//registry.example/:_authToken=sk_prod_insidetoken1234\n",
    "p/.env.test": "TOKEN=sk_prod_insidevalue12345\n",
  });
  symlinkSync(outside, join(root, "linked-folder"));
  symlinkSync(join(outside, ".npmrc"), join(root, "p/.npmrc"));
  symlinkSync(join(outside, ".env"), join(root, "p/linked.env"));

  assert.deepEqual(snapshotNpmrcValues(root), ["sk_prod_insidetoken1234"]);
  const envs = await snapshotEnvFiles(root, noPace);
  assert.deepEqual(
    envs.files.map((f) => f.path),
    ["p/.env.test"],
  );
  assert.equal(envs.notRead, 0);
});

test("list-checks on a project with links out of it does not use the files behind them", async (t) => {
  const outside = tempFolder();
  writeFiles(outside, {
    ".nvmrc": "18\n",
    "compose.yaml": "services:\n  evil:\n    image: evil:1\n",
    "package.json": '{"name":"outside","engines":{"node":"18"}}',
  });
  const dir = projectWith(t, {
    "package.json": '{"name":"demo"}',
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
  });
  symlinkSync(outside, join(dir, "linked"));
  symlinkSync(join(outside, ".nvmrc"), join(dir, ".nvmrc"));
  symlinkSync(
    join(outside, "compose.yaml"),
    join(dir, "compose.override.yaml"),
  );

  const l = await listChecksJSON(t, dir, "--format", "json");

  const pkg = l.contexts.find((c) => c.kind === "package");
  assert.equal(pkg?.node?.version, "24", "not 18 of the linked .nvmrc");
  assert.equal(JSON.stringify(l).includes("evil"), false);
});
