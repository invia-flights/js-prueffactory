// A slow, obviously right model of redaction for the tests: every occurrence
// of every spelling marks its bytes, and each maximal run of marked bytes is
// one placeholder. Overlapping and touching matches are such a run.

import { Placeholder } from "./redact.ts";

/**
 * referenceRedact returns input with each maximal run of bytes that lie in an
 * occurrence of one of the spellings replaced by the placeholder, and the
 * number of runs.
 */
export function referenceRedact(
  input: Buffer,
  spellings: readonly Buffer[],
): [Buffer, number] {
  const marked = new Uint8Array(input.length);
  for (const sp of spellings) {
    if (sp.length === 0) {
      continue;
    }
    for (let i = input.indexOf(sp); i >= 0; i = input.indexOf(sp, i + 1)) {
      marked.fill(1, i, i + sp.length);
    }
  }
  const parts: Buffer[] = [];
  let runs = 0;
  let i = 0;
  while (i < input.length) {
    if (marked[i] === 1) {
      let j = i;
      while (j < input.length && marked[j] === 1) {
        j++;
      }
      parts.push(Buffer.from(Placeholder));
      runs++;
      i = j;
    } else {
      let j = i;
      while (j < input.length && marked[j] !== 1) {
        j++;
      }
      parts.push(input.subarray(i, j));
      i = j;
    }
  }
  return [Buffer.concat(parts), runs];
}
