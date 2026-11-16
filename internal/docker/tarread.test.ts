import assert from "node:assert/strict";
import { test } from "node:test";

import { tarFiles } from "./tar.ts";
import { TarFileStream } from "./tarread.ts";

/** collect pushes the archive in chunks of the given size and returns what came. */
function collect(
  archive: Buffer,
  chunk: number,
  stopAfter = Infinity,
): { stream: TarFileStream; got: Buffer; pushes: number } {
  const parts: Buffer[] = [];
  let have = 0;
  const stream = new TarFileStream((bytes) => {
    parts.push(Buffer.from(bytes));
    have += bytes.length;
    return have < stopAfter;
  });
  let pushes = 0;
  for (let i = 0; i < archive.length; i += chunk) {
    pushes++;
    if (!stream.push(archive.subarray(i, i + chunk))) {
      break;
    }
  }
  return { stream, got: Buffer.concat(parts), pushes };
}

const content = Buffer.from("line one\nline two\n".repeat(100));

test("the file of an archive comes out whole, whatever the size of the chunks, after the folders in front of it are skipped", async () => {
  // tarFiles puts the parent folders in front of the file.
  const archive = await tarFiles([
    { path: "/jspf-out/deep/events.jsonl", content },
  ]);
  for (const chunk of [1, 7, 511, 512, 513, 4096, archive.length]) {
    const { stream, got } = collect(archive, chunk);
    assert.equal(got.toString(), content.toString(), `chunk ${String(chunk)}`);
    assert.equal(stream.size, content.length);
    assert.equal(stream.received, content.length);
    assert.equal(stream.bad, false);
  }
});

test("the size is known from the header before the file's bytes have all come, and the reader can be told to stop", async () => {
  const archive = await tarFiles([{ path: "/events.jsonl", content }]);
  const { stream, got, pushes } = collect(archive, 100, 300);
  assert.equal(stream.size, content.length);
  assert.ok(got.length >= 300 && got.length < content.length);
  assert.ok(pushes < Math.ceil(archive.length / 100), "the pushes stopped");
  assert.equal(stream.received, got.length);
});

test("an archive with an empty file gives size 0, and one without a file gives no size", async () => {
  const empty = collect(
    await tarFiles([{ path: "/e.jsonl", content: new Uint8Array(0) }]),
    512,
  );
  assert.equal(empty.stream.size, 0);
  assert.equal(empty.got.length, 0);

  const none = collect(Buffer.alloc(1024), 512);
  assert.equal(none.stream.size, null);
});

test("a stream that is no tar archive is bad", () => {
  const { stream, got } = collect(Buffer.from("x".repeat(600)), 100);
  assert.equal(stream.bad, true);
  assert.equal(stream.size, null);
  assert.equal(got.length, 0);
});

test("a size in base 256, which a file over 8 GiB has, is read", () => {
  const header = Buffer.alloc(512);
  header.write("events.jsonl", 0, "latin1");
  header[124] = 0x80;
  header.writeBigUInt64BE(9n * 1024n ** 3n, 128);
  header[156] = 0x30;
  header.write("ustar", 257, "latin1");
  const { stream } = collect(header, 512);
  assert.equal(stream.size, 9 * 1024 ** 3);
});
