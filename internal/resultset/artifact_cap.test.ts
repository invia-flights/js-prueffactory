// An artifact that carries a cap is cut by finalize, after redaction: the raw
// output of a tool that could not be read (see checks/tool_output.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Redactor } from "../redact/redact.ts";
import { finalize } from "./finalize.ts";
import { newArtifact, newSet } from "./zero.ts";

const cap = 1 << 20;
// Made up, like every secret of this repository.
const secret = "ghp_9fK3mQx7TzLw2VbN8sYcR4dJhP6aEuG1oXiA";

function setWith(content: Buffer, maxBytes?: number) {
  const s = newSet();
  s.artifacts.push(
    newArtifact({
      id: "a1",
      path: "artifacts/repository.dockerfile/C-0001/hadolint-1.stdout.txt",
      media_type: "text/plain; charset=utf-8",
      check_id: "repository.dockerfile",
      content,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }),
  );
  return s;
}

test("an artifact within its cap is kept whole and not marked cut", () => {
  const s = setWith(Buffer.from("a".repeat(1000)), cap);
  finalize(s);
  const a = s.artifacts[0];
  assert.ok(a);
  assert.equal(a.truncated, false);
  assert.equal(a.size, 1000);
});

test("an artifact over its cap is cut at the cap, marked cut, and says how much was there", () => {
  const s = setWith(Buffer.from("a".repeat(cap + 5000)), cap);
  finalize(s);
  const a = s.artifacts[0];
  assert.ok(a?.content);
  assert.equal(a.truncated, true);
  assert.ok(a.size <= cap, `${String(a.size)} bytes`);
  assert.equal(a.size, a.content.length);
  assert.equal(a.sha256, createHash("sha256").update(a.content).digest("hex"));
  const tail = Buffer.from(a.content).toString("utf8").slice(-200);
  assert.match(tail, new RegExp(`the tool wrote ${String(cap + 5000)} bytes`));
  assert.ok(Buffer.from(a.content).toString("utf8").startsWith("aaaa"));
});

test("a cut never ends inside a character", () => {
  // "é" is two bytes: an odd cap lands between them.
  const s = setWith(Buffer.from("é".repeat(cap)), cap);
  finalize(s);
  const text = Buffer.from(s.artifacts[0]?.content ?? []).toString("utf8");
  assert.ok(!text.includes("�"), "the cut split a character");
});

test("a secret near the cap is redacted before the cut, never left half in the artifact", () => {
  // The cut point depends on the length of the note, so try every distance
  // from the cap where the secret may start or end around it.
  for (let distance = 40; distance < 200; distance++) {
    const s = setWith(
      Buffer.from("x".repeat(cap - distance) + secret + "y".repeat(10000)),
      cap,
    );
    const redactor = new Redactor();
    redactor.addFrom("gitleaks", secret);
    redactor.apply(s);
    finalize(s);
    const a = s.artifacts[0];
    assert.ok(a?.content);
    assert.ok(a.redacted && a.truncated, `distance ${String(distance)}`);
    const text = Buffer.from(a.content).toString("utf8");
    assert.ok(
      !text.includes("ghp_") && !text.includes("9fK3m"),
      `a piece of the secret is in the artifact at distance ${String(distance)}`,
    );
  }
});

// Redaction is bounded by the cap: an artifact longer than its cap is cut
// ahead of redaction to the cap plus the longest registered spelling, so the
// work per artifact does not depend on what the tool printed.

/** assertNoFragment checks that no piece of the secret of 4 bytes or more is in the content. */
function assertNoFragment(content: Uint8Array, what: string): void {
  const text = Buffer.from(content).toString("latin1");
  for (let i = 0; i + 4 <= secret.length; i++) {
    for (let len = 4; i + len <= secret.length; len++) {
      assert.ok(
        !text.includes(secret.slice(i, i + len)),
        `${what}: ${secret.slice(i, i + len)} is in the artifact`,
      );
    }
  }
}

test("an artifact of 50 MiB with a cap of 1 MiB is redacted over the cap and the longest spelling only", () => {
  const big = Buffer.alloc(50 << 20, "a");
  const at = (offset: number): void => {
    big.write(secret, offset);
  };
  at(1000); // inside the cap
  at(cap - 10); // straddles the cap
  at(cap + 1000); // beyond the cap and the longest spelling: never looked at
  at(40 << 20); // far beyond
  const s = setWith(big, cap);
  const redactor = new Redactor();
  redactor.addFrom("gitleaks", secret);
  const count = redactor.apply(s);
  assert.equal(count, 2, "only the stretches the cut keeps are replaced");
  finalize(s);
  const a = s.artifacts[0];
  assert.ok(a?.content);
  assert.ok(a.redacted);
  assert.ok(a.truncated);
  assert.ok(a.size <= cap, `${String(a.size)} bytes`);
  assert.match(
    Buffer.from(a.content).toString("utf8").slice(-200),
    new RegExp(`the tool wrote ${String(50 << 20)} bytes`),
  );
  assertNoFragment(a.content, "50 MiB");
});

test("a secret that straddles the cap leaves no fragment of 4 bytes in the artifact", () => {
  for (let distance = 1; distance < secret.length + 60; distance++) {
    const s = setWith(
      Buffer.from("x".repeat(cap - distance) + secret + "y".repeat(100000)),
      cap,
    );
    const redactor = new Redactor();
    redactor.addFrom("gitleaks", secret);
    redactor.apply(s);
    finalize(s);
    const a = s.artifacts[0];
    assert.ok(a?.content);
    assert.ok(a.truncated, `distance ${String(distance)}`);
    assertNoFragment(a.content, `distance ${String(distance)}`);
  }
});

test("a secret cut off by the bound is not left as a fragment when redaction made the text shorter", () => {
  // Five secrets at the start shrink the text by 150 bytes, which is more
  // than what the bound keeps after the cap, so a text that is cut only
  // after redaction would end inside the sixth secret.
  const small = 1000;
  for (let distance = 0; distance < secret.length; distance++) {
    const text =
      secret.repeat(5) +
      "x".repeat(small + secret.length - distance - secret.length * 5) +
      secret +
      "z".repeat(5000);
    const s = setWith(Buffer.from(text), small);
    const redactor = new Redactor();
    redactor.addFrom("gitleaks", secret);
    redactor.apply(s);
    finalize(s);
    const a = s.artifacts[0];
    assert.ok(a?.content);
    assert.ok(a.truncated, `distance ${String(distance)}`);
    assert.ok(a.size <= small);
    assertNoFragment(a.content, `distance ${String(distance)}`);
  }
});

test("an artifact within its cap is redacted whole, and one without a cap too", () => {
  for (const max of [cap, undefined]) {
    const s = setWith(
      Buffer.from("a".repeat(1000) + secret + "b".repeat(1000)),
      max,
    );
    const redactor = new Redactor();
    redactor.addFrom("gitleaks", secret);
    assert.equal(redactor.apply(s), 1);
    finalize(s);
    const a = s.artifacts[0];
    assert.ok(a?.content);
    assert.equal(a.truncated, false);
    assert.equal(
      Buffer.from(a.content).toString("utf8"),
      "a".repeat(1000) + "[REDACTED]" + "b".repeat(1000),
    );
  }
});
