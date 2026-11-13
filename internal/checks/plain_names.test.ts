import assert from "node:assert/strict";
import { test } from "node:test";

import { csvField, needsPlainName, plainName } from "./plain_names.ts";

test("a name has a plain name when Redocly may read it as a pattern or it has a comma", () => {
  for (const name of [
    "a*.yaml",
    "a?.yaml",
    "a[1].yaml",
    "a[.yaml",
    "a].yaml",
    "a{1}.yaml",
    "a{.yaml",
    "a}.yaml",
    "a,b.yaml",
    "+(a|b).yaml",
    "@(a).yaml",
    "!(a).yaml",
    "*(a).yaml",
  ]) {
    assert.ok(needsPlainName(name), name);
  }
  for (const name of [
    "api.yaml",
    "api v1 (copy).yaml",
    "api-v1_final.json",
    "a@b.yaml",
    "a!b.yaml",
    "a+b.yaml",
    "(a).yaml",
    "a\\b.yaml",
    "ä.yaml",
  ]) {
    assert.ok(!needsPlainName(name), name);
  }
});

test("a plain name keeps a plain extension, differs per number and skips the names of files in the folder", () => {
  const none = new Set<string>();
  assert.equal(plainName("a/b[1].yaml", 1, none), "jspf-file-1.yaml");
  assert.equal(plainName("a/b[1].yaml", 2, none), "jspf-file-2.yaml");
  assert.equal(plainName("b[1].JSON", 3, none), "jspf-file-3.JSON");
  // An extension that is not plain is left out, and so is none.
  assert.equal(plainName("b[1].y*ml", 4, none), "jspf-file-4");
  assert.equal(plainName("b[1]", 5, none), "jspf-file-5");
  const taken = new Set(["a/jspf-file-1.yaml", "a/jspf-file-2.yaml"]);
  assert.equal(plainName("a/b[1].yaml", 1, taken), "jspf-file-3.yaml");
  // The same name in another folder is no collision.
  assert.equal(plainName("c/b[1].yaml", 1, taken), "jspf-file-1.yaml");
});

test("a path with a comma, a double quote or a line break is one CSV field and any other is unchanged", () => {
  assert.equal(csvField("/snapshot/a/values.yaml"), "/snapshot/a/values.yaml");
  assert.equal(
    csvField("/snapshot/a [x]{y}*/v.yaml"),
    "/snapshot/a [x]{y}*/v.yaml",
  );
  assert.equal(csvField("/snapshot/a,b/v.yaml"), '"/snapshot/a,b/v.yaml"');
  assert.equal(csvField('/snapshot/a"b/v.yaml'), '"/snapshot/a""b/v.yaml"');
  assert.equal(csvField("/snapshot/a\nb/v.yaml"), '"/snapshot/a\nb/v.yaml"');
});
