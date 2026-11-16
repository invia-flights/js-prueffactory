// The target index keeps parsed documents only up to a budget of source bytes
// (spec 15, P10), so that many large files do not add up to gigabytes of
// documents. Beyond the budget the answers stay the same: the question that
// needs the documents reads and parses the file again.
import assert from "node:assert/strict";
import { test } from "node:test";

import { tree } from "./checks.testutil.ts";
import { TargetIndex } from "./target_index.ts";
import { countIndexWork } from "./target_index.testutil.ts";

test("beyond its budget the index keeps no parsed documents and answers the same by reading again", (t) => {
  // 40 manifests of about 25 KB: 1 MB in all, against a budget of 300 KB.
  const manifests: Record<string, string> = {};
  for (let i = 0; i < 40; i++) {
    let text = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm${String(i)}\ndata:\n`;
    for (let k = 0; k < 700; k++) {
      text += `  key${String(k)}: value number ${String(k)} of ${String(i)}\n`;
    }
    manifests[`k8s/m${String(i)}.yaml`] = text;
  }
  const proj = tree(t, manifests);
  const budget = 300_000;
  const small = new TargetIndex(proj.root, budget);
  const large = new TargetIndex(proj.root);
  const work = countIndexWork(t);

  // The name in metadata of each manifest.
  const names = (index: TargetIndex): string[] =>
    Object.keys(manifests).map((rel) => {
      const facts = index.file(rel);
      assert.ok(facts.kind === "read" && facts.manifest, rel);
      const metadata = index.manifestDocs(rel)[0]?.content[0]?.content[5];
      return metadata?.content[1]?.value ?? "";
    });
  const answers = names(small);

  assert.deepEqual(answers, names(large));
  assert.deepEqual(
    answers,
    Object.keys(manifests).map((_, i) => `cm${String(i)}`),
  );
  assert.ok(small.retainedBytes() <= budget, String(small.retainedBytes()));
  assert.ok(small.retainedBytes() > budget / 2, "the budget is used");
  assert.ok(large.retainedBytes() > budget, "the default budget keeps them");
  // A file that the small index kept was read once by each index; one that it
  // dropped, a second time by the small one when its documents were asked for.
  const reads = [...work.reads.values()];
  assert.ok(reads.every((n) => n === 2 || n === 3));
  assert.ok(reads.some((n) => n === 2));
  assert.ok(reads.some((n) => n === 3));
  small.release();
  large.release();
  assert.equal(small.retainedBytes(), 0);
});
