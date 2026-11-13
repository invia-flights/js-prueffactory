// readCIDoc reads every YAML document of a CI file (spec 18, P4): which one
// is the header, which one the configuration, and how many are not read.
import assert from "node:assert/strict";
import { test } from "node:test";

import { readCIDoc } from "./gitlab_ci_yaml.ts";

const read = (text: string): ReturnType<typeof readCIDoc> =>
  readCIDoc(Buffer.from(text));

test("a file without a document reads as null with nothing ignored", () => {
  const doc = read("");
  assert.equal(doc.value, null);
  assert.equal(doc.header, null);
  assert.equal(doc.ignoredDocuments, 0);
});

test("a header is the first document when its only key is spec and a second follows", () => {
  const doc = read("spec:\n  inputs: {}\n---\nbuild:\n  script: make\n");
  assert.deepEqual(
    [...(doc.header?.value as Map<string, unknown>).keys()],
    ["spec"],
  );
  assert.deepEqual([...(doc.value as Map<string, unknown>).keys()], ["build"]);
  assert.equal(doc.ignoredDocuments, 0);
  // Positions of the configuration count from the start of the file.
  assert.deepEqual(doc.position("/build"), { line: 4, column: 1 });
  assert.deepEqual(doc.header?.position("/spec"), { line: 1, column: 1 });
});

test("a quoted spec key is a header too", () => {
  const doc = read('"spec": {}\n---\nbuild: {}\n');
  assert.notEqual(doc.header, null);
});

test("a first document that is no header is the configuration and the rest is ignored", () => {
  for (const first of [
    "spec: {}\nbuild: {}\n",
    "build: {}\n",
    "[a]\n",
    "{}\n",
    "? [spec]\n: 1\n",
    "<<: {a: 1}\n",
    "~\n",
  ]) {
    const doc = read(`${first}---\nsecond: {}\n---\nthird: {}\n`);
    assert.equal(doc.header, null, first);
    assert.equal(doc.ignoredDocuments, 2, first);
  }
});

test("a header alone is the configuration", () => {
  const doc = read("spec:\n  inputs: {}\n");
  assert.equal(doc.header, null);
  assert.deepEqual([...(doc.value as Map<string, unknown>).keys()], ["spec"]);
  assert.equal(doc.ignoredDocuments, 0);
});

test("a header and two more documents leave two ignored", () => {
  const doc = read("spec: {}\n---\na: {}\n---\nb: {}\n---\nc: {}\n");
  assert.notEqual(doc.header, null);
  assert.equal(doc.ignoredDocuments, 2);
});

test("a YAML error in the configuration is an error of the file, also when a header comes first", () => {
  assert.throws(() => read("a: [\n"), /did not find expected node content/);
  assert.throws(
    () => read("spec: {}\n---\nb: [\n"),
    /line 3: did not find expected node content/,
  );
});

test("a YAML error in a document that is not read is no error of the file, and the document is counted", () => {
  // The first document is the configuration, so the second is not read.
  const second = read("a: {}\n---\nb: [\n");
  assert.deepEqual([...(second.value as Map<string, unknown>).keys()], ["a"]);
  assert.equal(second.ignoredDocuments, 1);
  // A header and a configuration, and a third document that does not parse.
  const third = read("spec: {}\n---\na: {}\n---\nb: [\n---\nc: {}\n");
  assert.notEqual(third.header, null);
  assert.deepEqual([...(third.value as Map<string, unknown>).keys()], ["a"]);
  assert.equal(third.ignoredDocuments, 2);
});

test("the documents after the ones that are read are counted by their markers, not decoded", () => {
  const text = `a: {}\n${"---\nb: 1\n".repeat(20_000)}`;
  assert.equal(read(text).ignoredDocuments, 20_000);
  // A marker is --- at the start of a line, followed by a space, a tab or the
  // end of the line; the same three characters elsewhere are none.
  const marks = "a: {}\n---\n--- \n---\t\n---x: 1\n  ---\nk: ---\n...\n";
  assert.equal(read(marks).ignoredDocuments, 3);
  assert.equal(read("a: {}\n---").ignoredDocuments, 1);
  assert.equal(read("a: {}\r\n---\r\nb: 1\r\n").ignoredDocuments, 1);
  // The marker of the document that is read, and what comes before it, are not
  // ignored documents.
  assert.equal(read("%YAML 1.2\n---\na: {}\n").ignoredDocuments, 0);
  assert.equal(read("# first\n---\na: {}\n---\nb: {}\n").ignoredDocuments, 1);
  assert.equal(
    read("---\nspec: {}\n---\na: {}\n---\nb: {}\n").ignoredDocuments,
    1,
  );
});
