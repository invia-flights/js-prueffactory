// Seam A without Docker: which files api.lint and schema.compile examine, and
// that they agree with artifacts.structured about what a JSON or YAML file is
// (spec 19, ticket 17; findings P14 and P9). Every test is a project of a few
// files and `list-checks --format json`.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";

const pkg = '{"name": "x", "version": "1.0.0"}\n';
const bom = "﻿";
const draft07 = "http://json-schema.org/draft-07/schema#";

/** applies says whether the Check applies to a project of the files. */
async function applies(
  t: TestContext,
  id: string,
  files: Record<string, string | Uint8Array>,
): Promise<boolean> {
  const dir = projectWith(t, { "package.json": pkg, ...files });
  const l = await listChecksJSON(t, dir, "--format", "json");
  return applicabilityAt(l, id, "project")[0] === "applicable";
}

describe("a byte order mark does not hide a file from api.lint and schema.compile", () => {
  test("the only OpenAPI description starts with a byte order mark", async (t) => {
    const files = { "api/openapi.json": `${bom}{"openapi": "3.0.3"}\n` };
    assert.equal(await applies(t, "artifacts.structured", files), true);
    assert.equal(await applies(t, "api.lint", files), true);
  });

  test("the only YAML OpenAPI description starts with a byte order mark", async (t) => {
    assert.equal(
      await applies(t, "api.lint", {
        "api/openapi.yaml": `${bom}openapi: 3.0.3\ninfo:\n  title: x\n`,
      }),
      true,
    );
  });

  test("the only schema file starts with a byte order mark", async (t) => {
    for (const files of [
      { "schemas/a.schema.json": `${bom}{"$schema": "${draft07}"}\n` },
      {
        "schemas/a.schema.yaml": `${bom}$schema: "${draft07}"\ntype: object\n`,
      },
    ]) {
      assert.equal(await applies(t, "schema.compile", files), true);
    }
  });
});

describe("a config file with a key named swagger or openapi is no OpenAPI description", () => {
  test("config/default.yaml with a map at swagger", async (t) => {
    const files = { "config/default.yaml": "swagger:\n  enabled: true\n" };
    assert.equal(await applies(t, "artifacts.structured", files), true);
    assert.equal(await applies(t, "api.lint", files), false);
  });

  const rows: [string, string, string, boolean][] = [
    ["swagger: a string 2.0", "a.yaml", 'swagger: "2.0"\n', true],
    ["swagger: a number 2.0", "a.yaml", "swagger: 2.0\n", true],
    ["openapi: a bare 3.0.3", "a.yaml", "openapi: 3.0.3\n", true],
    ["openapi: a string 3.1.0", "a.yaml", 'openapi: "3.1.0"\n', true],
    ["JSON openapi: a string", "a.json", '{"openapi": "3.0.3"}', true],
    ["JSON swagger: a number 2.0", "a.json", '{"swagger": 2.0}', true],
    ["openapi: true", "a.yaml", "openapi: true\n", false],
    ["openapi: a map", "a.yaml", "openapi: {}\n", false],
    ["swagger: yes as a string", "a.yaml", 'swagger: "yes"\n', false],
    ["openapi: 4", "a.yaml", "openapi: 4\n", false],
    ["openapi: 3 without a minor version", "a.yaml", "openapi: 3\n", false],
    ["swagger: 3.0", "a.yaml", "swagger: 3.0\n", false],
    ["a root that is a list", "a.yaml", "- openapi: 3.0.3\n", false],
    ["a JSON root that is a list", "a.json", '[{"openapi": "3.0.3"}]', false],
    ["JSON openapi: a map", "a.json", '{"openapi": {}}', false],
    ["JSON swagger: true", "a.json", '{"swagger": true}', false],
  ];
  for (const [name, file, text, want] of rows) {
    test(`${name} is ${want ? "a target" : "no target"}`, async (t) => {
      assert.equal(await applies(t, "api.lint", { [file]: text }), want);
    });
  }
});
