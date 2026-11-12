// Seam A without Docker: list-checks reads and parses every YAML file once to
// decide which Checks apply (spec 15, P10). schema.compile, api.lint,
// repository.kubernetes and artifacts.structured each used to read and parse
// every file to find their targets.
//
// Before the target index, the same test with a counter on the file reader
// (watchFileReads of the test kit, on the suffix .yaml) saw every file opened
// four times. The index is counted through its observer now, because
// repository.shell reads the first bytes of every file for a shebang and that
// read is none of the four.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { decodeYAMLDocuments } from "../checks/structured_parse.ts";
import { countIndexWork, mostWork } from "../checks/target_index.testutil.ts";
import { heldFiles } from "../checks/target_index.ts";
import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";

/** manyYAMLFiles is a project of n small YAML files of four kinds. */
export function manyYAMLFiles(n: number): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
  };
  for (let i = 0; i < n; i++) {
    const name = `conf/f${String(i)}.yaml`;
    switch (i % 4) {
      case 0:
        files[name] = `name: item${String(i)}\nvalues:\n  - a\n  - b\n`;
        break;
      case 1:
        files[name] =
          `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c${String(i)}\n`;
        break;
      case 2:
        files[name] =
          `openapi: 3.0.3\ninfo:\n  title: t${String(i)}\n  version: "1"\npaths: {}\n`;
        break;
      default:
        files[name] =
          `$schema: https://json-schema.org/draft/2020-12/schema\ntype: object\n`;
    }
  }
  return files;
}

test("list-checks reads and parses each of 600 YAML files once", async (t) => {
  const dir = projectWith(t, manyYAMLFiles(600));
  const work = countIndexWork(t);

  const l = await listChecksJSON(t, dir, "--format", "json");

  for (const id of [
    "schema.compile",
    "api.lint",
    "repository.kubernetes",
    "artifacts.structured",
  ]) {
    assert.equal(applicabilityAt(l, id, "project")[0], "applicable", id);
  }
  assert.equal(work.reads.size, 601, "600 YAML files and package.json");
  assert.equal(mostWork(work.reads), 1);
  assert.equal(mostWork(work.analyses), 1);
});

test("the index of a list-checks call is gone when the call ends, and the next call starts its own", async (t) => {
  const dir = projectWith(t, manyYAMLFiles(40));
  const work = countIndexWork(t);

  await listChecksJSON(t, dir, "--format", "json");
  assert.equal(heldFiles(), 0);
  await listChecksJSON(t, dir, "--format", "json");

  assert.equal(heldFiles(), 0);
  assert.equal(work.reads.size, 41, "40 YAML files and package.json");
  assert.equal(mostWork(work.reads), 2, "one read per file in each call");
});

/** bigYAMLFiles is n YAML files of about 35,000 bytes each, of the four kinds. */
function bigYAMLFiles(n: number): Record<string, string> {
  const heads = [
    "name: item\nvalues:\n",
    "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\ndata:\n",
    "openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths: {}\nx:\n",
    "$schema: https://json-schema.org/draft/2020-12/schema\ntype: object\nx:\n",
  ];
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
  };
  for (let i = 0; i < n; i++) {
    const lines = [heads[i % 4] ?? ""];
    for (let k = 0; k < 800; k++) {
      lines.push(
        `  key${String(k)}: value number ${String(k)} with some text\n`,
      );
    }
    files[`conf/f${String(i)}.yaml`] = lines.join("");
  }
  return files;
}

const cpuMillis = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

test("list-checks on 600 YAML files of 21 MB costs a small multiple of parsing them once", async (t) => {
  // The call took 16.5 seconds on such a project while four readers each
  // parsed every file. Measured here, in CPU time of the process so that a
  // busy machine moves both sides alike, it cost 2.7 times one parse of the
  // files before the index and 1.3 times after. The bound is 2 times plus a
  // margin.
  const files = bigYAMLFiles(600);
  const dir = projectWith(t, files);
  const texts = Object.keys(files)
    .filter((n) => n.endsWith(".yaml"))
    .map((n) => readFileSync(join(dir, n)));
  assert.ok(texts.reduce((n, b) => n + b.length, 0) > 20_000_000);
  const startParse = cpuMillis();
  for (const text of texts) {
    decodeYAMLDocuments(text);
  }
  const oneParse = cpuMillis() - startParse;

  const start = cpuMillis();
  await listChecksJSON(t, dir, "--format", "json");
  const listing = cpuMillis() - start;

  assert.ok(
    listing < 2 * oneParse + 300,
    `list-checks took ${String(Math.round(listing))} ms of CPU, one parse of the files takes ${String(Math.round(oneParse))} ms`,
  );
});
