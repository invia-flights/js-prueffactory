import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { marshal } from "../gocompat/json.ts";
import { clean, fence, text as escapedText } from "../render/escape.ts";
import { md } from "../render/render.testutil.ts";
import { finding } from "../resultset/resultsettest/findings.testutil.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import { ReportShape, TrustUntrusted } from "../resultset/types.ts";
import { newEvidence } from "../resultset/zero.ts";
import { newRedactor } from "./redact.ts";

// secret is made up. It is not a real credential.
const secret = "sk_prod_4f9a77bbc1d2e3f4";

// Every character that the renderer drops, so that a value with one inside it
// is read as the plain value again by whoever looks at report.md.
const hiddenCharacters: Record<string, string> = {
  "zero-width space": "\u200b",
  "zero-width joiner": "\u200d",
  "right-to-left override": "\u202e",
  "byte order mark": "\ufeff",
  "soft hyphen": "\u00ad",
  nul: "\u0000",
  bell: "\u0007",
  escape: "\u001b",
  "vertical tab": "\u000b",
  "form feed": "\u000c",
  delete: "\u007f",
  "next line": "\u0085",
  "line separator": "\u2028",
  "paragraph separator": "\u2029",
};

const joined = (hidden: string): string =>
  secret.slice(0, 12) + hidden + secret.slice(12);

describe("a known value with a hidden character inside it", () => {
  for (const [name, hidden] of Object.entries(hiddenCharacters)) {
    test(`stays hidden after the renderer drops the ${name}`, () => {
      const r = newRedactor();
      r.add(secret);
      const [out, n] = r.string(`token ${joined(hidden)} end`);
      assert.equal(n, 1);
      for (const shown of [clean(out), fence(out), escapedText(out)]) {
        assert.ok(!shown.includes(secret.slice(0, 16)), shown);
        assert.ok(!shown.includes("77bb"), shown);
        assert.ok(shown.includes("REDACTED"), shown);
      }
    });
  }

  test("a text without a hidden character or without a known value stays as it is", () => {
    const r = newRedactor();
    r.add(secret);
    assert.deepEqual(r.string("plain\ttext\n"), ["plain\ttext\n", 0]);
    assert.deepEqual(r.string("a\u200bb"), ["a\u200bb", 0]);
  });

  test("is hidden in Evidence text of report.md and report.json", () => {
    const r = newRedactor();
    r.add(secret);
    for (const [name, hidden] of Object.entries(hiddenCharacters)) {
      const s = minimal();
      const f = finding("src/a.js", "title", true);
      f.evidence = [
        newEvidence({
          kind: "tool_output",
          text: `line\n${joined(hidden)}\nend`,
          origin: "tool",
          trust: TrustUntrusted,
        }),
      ];
      s.findings = [f];
      r.apply(s);
      const json = marshal(s, ReportShape, { indent: "  ", escapeHTML: false });
      const report = md(s);
      for (const [file, body] of [
        ["report.json", json],
        ["report.md", report],
      ] as const) {
        const plain = body.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
        assert.ok(!plain.includes(secret.slice(0, 16)), `${name} ${file}`);
        assert.ok(!plain.includes("77bb"), `${name} ${file}`);
      }
    }
  });
});
