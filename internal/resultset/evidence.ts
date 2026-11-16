import { createHash } from "node:crypto";

import {
  cutUTF8,
  trimSpace,
  utf8Bytes,
  utf8Length,
} from "../gocompat/strings.ts";
import {
  type Artifact,
  type Execution,
  MaxEvidenceBytes,
  MaxStackFrames,
  type Set,
} from "./types.ts";
import { holdsReplaced } from "./replaced.ts";
import { newArtifact } from "./zero.ts";

/** evidenceKindStackTrace is the evidence kind whose frames are counted. */
export const evidenceKindStackTrace = "stack_trace";

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * capEvidence cuts every evidence text that is over the caps and keeps the
 * full text in an artifact. A stack trace keeps at most MaxStackFrames frames,
 * and every text is cut to MaxEvidenceBytes UTF-8 bytes at a character
 * boundary. The item records the UTF-8 size of the original text and the
 * artifact that holds it.
 *
 * It runs before IDs are assigned: the artifact gets a temporary ID and a path
 * made from the SHA-256 of its content, so neither depends on arrival order.
 */
export function capEvidence(s: Set): void {
  const execByKey = new Map<string, Execution>();
  for (const e of s.checks) {
    execByKey.set(e.id, e);
  }
  const have = new Map<string, Artifact>(); // content hash -> its artifact
  for (const f of s.findings) {
    for (const ev of f.evidence) {
      if (ev.original_size !== null) {
        continue; // already cut by whoever produced it
      }
      const capped = capText(ev.kind, ev.text);
      if (capped === ev.text) {
        continue;
      }
      const content = utf8Bytes(ev.text);
      const hash = sha256Hex(content);
      let made = have.get(hash);
      if (made === undefined) {
        made = newArtifact({
          id: "evidence-" + hash.slice(0, 16),
          path: "artifacts/evidence/" + hash.slice(0, 16) + ".txt",
          media_type: "text/plain; charset=utf-8",
          check_id: f.check_id,
          content,
        });
        have.set(hash, made);
        s.artifacts.push(made);
      }
      if (holdsReplaced(ev, ["text"])) {
        // The text was redacted before this artifact was made from it, so the
        // flag comes from the Redactor's note, never from the placeholder.
        made.redacted = true;
      }
      const key = made.id;
      const size = utf8Length(ev.text);
      ev.text = capped;
      ev.original_size = size;
      ev.artifact_id = key;
      const e = execByKey.get(f.execution_id);
      if (e !== undefined && !e.artifact_ids.includes(key)) {
        e.artifact_ids.push(key);
      }
    }
  }
}

/** capText applies the frame limit and the byte cap. */
export function capText(kind: string, text: string): string {
  if (kind === evidenceKindStackTrace) {
    text = capFrames(text);
  }
  return cutUTF8(text, MaxEvidenceBytes);
}

/** isFrame says whether a stack trace line is a frame, as in "    at fn (file:1:2)". */
function isFrame(line: string): boolean {
  return trimSpace(line).startsWith("at ");
}

/** capFrames keeps the lines up to and including the MaxStackFrames-th frame. */
function capFrames(text: string): string {
  const lines = text.split("\n");
  let frames = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!isFrame(lines[i] ?? "")) {
      continue;
    }
    frames++;
    if (frames > MaxStackFrames) {
      return lines.slice(0, i).join("\n");
    }
  }
  return text;
}

/** countFrames is what the validator uses. */
export function countFrames(text: string): number {
  return text.split("\n").filter(isFrame).length;
}

/**
 * fillArtifactDigests sets the size and SHA-256 of every artifact whose bytes
 * are in the result set.
 */
export function fillArtifactDigests(s: Set): void {
  for (const a of s.artifacts) {
    if (a.content === null) {
      continue;
    }
    a.sha256 = sha256Hex(a.content);
    a.size = a.content.length;
  }
}

/**
 * capArtifacts cuts every artifact whose maxBytes is below the size of its
 * content, and marks it truncated. The cut keeps the start, which is where
 * the shape of a tool's output shows, ends at a character, and is followed by
 * one line that records how many bytes the content had, as a cut Evidence
 * item records its original size. The artifact stays within maxBytes with
 * that line.
 *
 * It runs after redaction, so a secret is replaced whole before the cut and
 * never left half in the artifact, and before the digests, which are made
 * from what is written.
 */
export function capArtifacts(s: Set): void {
  for (const a of s.artifacts) {
    const max = a.maxBytes;
    // An artifact that redaction already cut (uncutBytes) is marked and
    // noted even when redaction made what is left shorter than the cap.
    if (
      max === undefined ||
      a.content === null ||
      (a.uncutBytes === undefined && a.content.length <= max)
    ) {
      continue;
    }
    const original = a.uncutBytes ?? a.content.length;
    const note = (kept: number): Buffer =>
      Buffer.from(
        `\n[js-prueffactory cut this text: the tool wrote ${String(original)} bytes, the first ${String(kept)} are kept]\n`,
      );
    let keep = Math.min(a.content.length, Math.max(0, max - note(max).length));
    // Do not end inside a multi-byte character: skip back over continuation bytes.
    while (keep > 0 && ((a.content[keep] ?? 0) & 0xc0) === 0x80) {
      keep--;
    }
    a.content = Buffer.concat([a.content.subarray(0, keep), note(keep)]);
    a.truncated = true;
  }
}
