// A YAML file that does not parse is still an API description when a line at
// column 0 holds `openapi` or `swagger` with a version (spec 19, ticket 17,
// story 37): api.lint then reports the file as unparseable instead of leaving
// it out. The rule is deliberate, so that a broken description is not silent.
import assert from "node:assert/strict";
import { test } from "node:test";

import { yamlDescribesAPI } from "./openapi_version.ts";

test("a file whose YAML does not parse is a target when a line at column 0 holds a version at openapi or swagger", () => {
  for (const text of [
    "openapi: 3.0.3\ninfo: [\n",
    "info: [\nswagger: '2.0'\n",
    'info: [\n"openapi": "3.1.0"\n',
  ]) {
    assert.equal(yamlDescribesAPI([], true, text), true, text);
  }
});

test("a file whose YAML does not parse is no target when the key is indented, holds no version or the file parses without it", () => {
  for (const text of [
    "info: [\n  openapi: 3.0.3\n",
    "info: [\nopenapi: {enabled: true}\n",
    "info: [\nswagger: 3.0\n",
  ]) {
    assert.equal(yamlDescribesAPI([], true, text), false, text);
  }
  assert.equal(yamlDescribesAPI([], false, "openapi: 3.0.3\n"), false);
});
