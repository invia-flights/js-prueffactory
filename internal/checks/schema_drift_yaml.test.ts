// The caps of the YAML-as-values read of schema.drift (spec 19, review fix A1):
// a file of aliases that names a large scalar cannot make the tool write
// hundreds of gigabytes of JSON text, and the walk watches the Run's signal.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { structuredText } from "./structured_file.ts";
import { driftDiff } from "./schema_drift_results.ts";
import { driftMaxYAMLBytes, yamlAsJSON } from "./schema_drift_yaml.ts";
import { Turns } from "./turns.ts";

const text = (s: string): Uint8Array => Buffer.from(s, "utf8");

function docsOf(yaml: string) {
  const got = structuredText("a.yaml", text(yaml));
  assert.ok(got.yaml !== null && got.yaml.error === null);
  return got.yaml.docs;
}

test("a file of aliases of a large scalar meets the cap of bytes and is compared as text, within 1 GB of heap", (t) => {
  const dir = t.diagnostic.bind(t);
  const script = `
    import { driftDiff } from ${JSON.stringify(new URL("./schema_drift_results.ts", import.meta.url).href)};
    import { Turns } from ${JSON.stringify(new URL("./turns.ts", import.meta.url).href)};
    // One anchored scalar of 1 MiB and 300,000 aliases of it: a file of about 1.3 MiB, far
    // fewer nodes than the node cap, and 300 GB of JSON text when it is written out.
    const bomb = 'big: &b "' + "x".repeat(1 << 20) + '"\\nlist: [' + Array.from({ length: 300_000 }, () => "*b").join(", ") + "]\\n";
    const turns = new Turns(new AbortController().signal);
    const started = Date.now();
    const same = await driftDiff("bomb.yaml", Buffer.from(bomb), Buffer.from(bomb), turns);
    const other = await driftDiff("bomb.yaml", Buffer.from(bomb), Buffer.from(bomb + "extra: 1\\n"), turns);
    console.log(JSON.stringify({ same: [same[1], same[2], same[3]], other: [other[1], other[2], other[3]], ms: Date.now() - started }));
  `;
  const out = execFileSync(
    process.execPath,
    ["--max-old-space-size=1024", "--input-type=module", "-e", script],
    { encoding: "utf8", timeout: 120_000, maxBuffer: 1 << 20 },
  );
  const got = JSON.parse(out) as {
    same: unknown[];
    other: unknown[];
    ms: number;
  };
  dir(`took ${String(got.ms)} ms`);
  assert.deepEqual(got.same, [false, "text", "bytes"]);
  assert.deepEqual(got.other, [true, "text", "bytes"]);
  assert.ok(got.ms < 60_000, "the comparison took too long");
});

test("yamlAsJSON answers the cap it met, nodes or bytes", async () => {
  const turns = new Turns(new AbortController().signal);
  const docs = docsOf("a: &a [1, 2, 3]\nb: [*a, *a, *a]\n");
  assert.deepEqual(await yamlAsJSON(docs, turns, { maxNodes: 5 }), {
    cut: "nodes",
  });
  assert.deepEqual(await yamlAsJSON(docs, turns, { maxBytes: 10 }), {
    cut: "bytes",
  });
  const whole = await yamlAsJSON(docs, turns);
  assert.ok(whole !== undefined && "json" in whole);
  assert.equal(
    Buffer.from(whole.json).toString("utf8"),
    '{"a":[1,2,3],"b":[[1,2,3],[1,2,3],[1,2,3]]}',
  );
  assert.ok(driftMaxYAMLBytes >= 1 << 20);
});

test("yamlAsJSON ends with the error of a signal that has ended", async () => {
  const ended = new AbortController();
  const docs = docsOf(
    "list: [" +
      Array.from({ length: 2000 }, (_, i) => String(i)).join(", ") +
      "]\n",
  );
  ended.abort();
  await assert.rejects(
    yamlAsJSON(docs, new Turns(ended.signal)),
    /context canceled/,
  );
});

test("a cut is reported by driftDiff only for a YAML file", async () => {
  const turns = new Turns(new AbortController().signal);
  const [, differs, compared, cut] = await driftDiff(
    "a.json",
    text('{"a":1}'),
    text('{"a":2}'),
    turns,
  );
  assert.deepEqual([differs, compared, cut], [true, "values", null]);
});
