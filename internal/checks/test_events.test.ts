// How the event file is read, beyond the Go tests: Go reads it with
// bufio.Scanner and json.Unmarshal into a struct, and the port keeps their
// rules. A known gap follows from them: a line that does not decode (a field
// of the wrong type, as in `"id":"two"`) is skipped without a count and
// without a Limitation, so a test it announced, or the result of one, is
// missing from the Run without a word in the Report.
import assert from "node:assert/strict";
import { test } from "node:test";

import { EventReader, parseTestEvents } from "./test_events.ts";

const found = (id: number, title: string): string =>
  `{"ev":"found","id":${String(id)},"file":"/work/a.js","title":"${title}","fullTitle":"${title}"}`;

test("a line that ends in CRLF is read without its CR, and a line that does not decode is skipped", () => {
  const ev = parseTestEvents(
    Buffer.from(
      found(1, "a") +
        "\r\n" +
        `{"ev":"found","id":"two"}\n` + // a type error skips the line, as in Go
        `{"EV":"found","ID":3,"FullTitle":"c"}\n` + // names match without case
        `{"ev":"result","id":1,"outcome":"passed","duration":2.9}`,
    ),
  );
  assert.deepEqual(
    ev.tests.map((t) => [t.fullTitle, t.outcome, t.durationMS]),
    [
      ["a", "passed", 2],
      ["c", "", 0],
    ],
  );
  assert.equal(ev.ended, false);
});

test("a line over the line limit is skipped and counted, and the lines after it are read", () => {
  const long = `{"ev":"found","title":"` + "x".repeat(16 << 20) + `"}`;
  const ev = parseTestEvents(
    Buffer.from(
      [found(1, "a"), long, found(2, "b"), `{"ev":"end"}`].join("\n"),
    ),
  );
  assert.deepEqual(
    ev.tests.map((t) => t.fullTitle),
    ["a", "b"],
  );
  assert.equal(ev.ended, true);
  assert.equal(ev.skippedLines, 1);
  assert.equal(ev.unreadBytes, 0);
  assert.equal(ev.incomplete, true);
});

/** feed writes the text to a reader in chunks of the given size. */
function feed(reader: EventReader, data: Buffer, chunk: number): boolean[] {
  const wanted: boolean[] = [];
  for (let i = 0; i < data.length; i += chunk) {
    wanted.push(reader.write(data.subarray(i, i + chunk)));
  }
  return wanted;
}

test("the chunks the stream arrives in make no difference to what is read", () => {
  const text = Buffer.from(
    [
      found(1, "a"),
      "x".repeat(300), // a line over a lowered line limit
      found(2, "b") + "\r",
      `{"ev":"end"}`, // the last line has no newline
    ].join("\n"),
  );
  const results = [1, 2, 7, 64, text.length].map((chunk) => {
    const reader = new EventReader({ line: 200 });
    feed(reader, text, chunk);
    const ev = reader.finish(null);
    return [ev.tests.map((t) => t.fullTitle), ev.ended, ev.skippedLines];
  });
  for (const r of results) {
    assert.deepEqual(r, [["a", "b"], true, 1]);
  }
});

test("a file over the file limit is read up to the limit, and the bytes beyond it are the ones not read", () => {
  const lines = [1, 2, 3, 4].map((i) => found(i, `t${String(i)}`) + "\n");
  const text = Buffer.from(lines.join("") + `{"ev":"end"}\n`);
  // The limit cuts the file inside the line of test 3.
  const limit = (lines[0]?.length ?? 0) + (lines[1]?.length ?? 0) + 10;
  const reader = new EventReader({ file: limit });

  const wanted = feed(reader, text, 25);
  const ev = reader.finish(text.length);

  assert.equal(wanted.at(-1), false, "the writer is told to stop");
  assert.deepEqual(
    ev.tests.map((t) => t.fullTitle),
    ["t1", "t2"],
  );
  assert.equal(ev.ended, false);
  assert.equal(ev.unreadBytes, text.length - limit);
  assert.equal(ev.skippedLines, 0);
  assert.equal(ev.fileLimit, limit);
  assert.equal(ev.incomplete, true);
});

test("without a size from the source, the bytes offered beyond the file limit are the ones not read", () => {
  const reader = new EventReader({ file: 100 });
  reader.write(Buffer.from(found(1, "a") + "\n"));
  reader.write(Buffer.from("y".repeat(300)));
  const ev = reader.finish(null);
  assert.equal(ev.unreadBytes, found(1, "a").length + 1 + 300 - 100);
});

test("a stream that ends before the size the source announced leaves the missing bytes as not read", () => {
  const text = Buffer.from(found(1, "a") + "\n");
  const reader = new EventReader();
  reader.write(text);
  const ev = reader.finish(text.length + 1000);
  assert.equal(ev.unreadBytes, 1000);
  assert.equal(ev.tests.length, 1);
});

test("a file that is read whole is complete", () => {
  const ev = parseTestEvents(
    Buffer.from(found(1, "a") + "\n" + `{"ev":"end"}\n`),
  );
  assert.equal(ev.incomplete, false);
  assert.equal(ev.skippedLines, 0);
  assert.equal(ev.unreadBytes, 0);
});

test("a file without an event line keeps its first MiB as raw, and a file with one keeps none", () => {
  const text = Buffer.from("plain text\n".repeat(200_000));
  const reader = new EventReader();
  feed(reader, text, 65_536);
  const ev = reader.finish(null);
  assert.equal(ev.started, false);
  assert.equal(ev.raw.length, 1 << 20);
  assert.equal(
    Buffer.from(ev.raw).toString(),
    text.subarray(0, 1 << 20).toString(),
  );
  assert.equal(
    parseTestEvents(Buffer.from(found(1, "a") + "\n")).raw.length,
    0,
  );
});

test("the end event carries the open resources when it lists them", () => {
  const listed = parseTestEvents(
    Buffer.from(`{"ev":"end","resources":["TCPServerWrap"]}\n`),
  );
  assert.deepEqual(listed.resources, ["TCPServerWrap"]);
  assert.equal(listed.resourcesKnown, true);
  const empty = parseTestEvents(Buffer.from(`{"ev":"end","resources":[]}\n`));
  assert.equal(empty.resourcesKnown, true);
  const none = parseTestEvents(Buffer.from(`{"ev":"end","resources":null}\n`));
  assert.equal(none.resourcesKnown, false);
});
