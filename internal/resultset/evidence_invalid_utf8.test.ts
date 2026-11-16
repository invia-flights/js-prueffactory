// The size of Evidence that held invalid UTF-8. Go kept the bytes of a tool's
// output as they were; the port decodes them first, and every invalid byte
// becomes U+FFFD, which takes three bytes. The Report then records a larger
// size than the tool wrote and cuts a text that Go kept whole. This file pins
// what happens today; spec 25 decides what becomes of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { at, evidence, handMade } from "./helpers.testutil.ts";
import { finalize } from "./finalize.ts";
import { MaxEvidenceBytes } from "./types.ts";

test("RECORDED GAP: 3000 invalid bytes of tool output are recorded as 9000 and cut below the cap", () => {
  const raw = Buffer.alloc(3000, 0xff); // never valid UTF-8
  assert.ok(raw.length < MaxEvidenceBytes, "Go would keep this text whole");
  const s = handMade();
  at(s.findings, 0).evidence = [evidence("tool_output", raw.toString("utf8"))];
  finalize(s);

  const ev = at(
    s.findings.flatMap((f) => f.evidence),
    0,
  );
  assert.equal(ev.original_size, 9000);
  // The cut ends at a character boundary: 1365 characters of 3 bytes.
  assert.equal(Buffer.byteLength(ev.text, "utf8"), 4095);
  assert.equal(ev.text, "�".repeat(1365));
  const artifact = s.artifacts.find((a) => a.id === ev.artifact_id);
  assert.ok(artifact?.content);
  assert.equal(artifact.content.length, 9000);
});
