// The one place that formats and parses RFC 3339 times: the Docker labels of
// a deadline, the Report's times, the registry answers, the advisory database
// and the CI start time of the Budget all go through it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRFC3339, parseRFC3339Nano } from "./time.ts";

const formatCases: readonly {
  name: string;
  at: Date;
  seconds: string;
  fraction: string;
}[] = [
  {
    name: "whole seconds",
    at: new Date("2026-11-12T10:00:00Z"),
    seconds: "2026-11-12T10:00:00Z",
    fraction: "2026-11-12T10:00:00Z",
  },
  {
    name: "milliseconds, without trailing zeros in the fraction",
    at: new Date("2026-11-12T10:00:00.500Z"),
    seconds: "2026-11-12T10:00:00Z",
    fraction: "2026-11-12T10:00:00.5Z",
  },
  {
    name: "a fraction that starts with zeros",
    at: new Date("2026-11-12T10:00:00.005Z"),
    seconds: "2026-11-12T10:00:00Z",
    fraction: "2026-11-12T10:00:00.005Z",
  },
  {
    name: "a time given with an offset is written in UTC",
    at: new Date("2026-10-25T10:15:00.123+02:00"),
    seconds: "2026-10-25T08:15:00Z",
    fraction: "2026-10-25T08:15:00.123Z",
  },
  {
    name: "a year below 1000 keeps four digits",
    at: new Date("0001-01-01T00:00:00Z"),
    seconds: "0001-01-01T00:00:00Z",
    fraction: "0001-01-01T00:00:00Z",
  },
];

for (const c of formatCases) {
  test(`formatRFC3339 writes ${c.name}`, () => {
    assert.equal(formatRFC3339(c.at), c.seconds);
    assert.equal(formatRFC3339(c.at, { fraction: true }), c.fraction);
  });
}

const parseCases: readonly {
  name: string;
  text: string;
  unixNano: bigint | undefined;
}[] = [
  {
    name: "a Z",
    text: "2026-11-12T10:00:00Z",
    unixNano: 1794477600000000000n,
  },
  {
    name: "a fraction of a second",
    text: "2026-11-12T10:00:00.5Z",
    unixNano: 1794477600500000000n,
  },
  {
    name: "nine digits of fraction",
    text: "2026-11-12T10:00:00.123456789Z",
    unixNano: 1794477600123456789n,
  },
  {
    name: "digits of fraction after the ninth are ignored",
    text: "2026-11-12T10:00:00.1234567891Z",
    unixNano: 1794477600123456789n,
  },
  {
    name: "a positive offset",
    text: "2026-11-12T12:00:00+02:00",
    unixNano: 1794477600000000000n,
  },
  {
    name: "a negative offset with minutes",
    text: "2026-11-12T05:30:00-04:30",
    unixNano: 1794477600000000000n,
  },
  {
    name: "a leap day",
    text: "2024-02-29T00:00:00Z",
    unixNano: 1709164800000000000n,
  },
  {
    name: "a one-digit hour, which Go's general parser accepts",
    text: "2026-11-12T1:00:00Z",
    unixNano: 1794445200000000000n,
  },
  { name: "a lower-case t", text: "2026-11-12t10:00:00Z", unixNano: undefined },
  { name: "no zone", text: "2026-11-12T10:00:00", unixNano: undefined },
  {
    name: "a date that does not exist",
    text: "2026-02-30T10:00:00Z",
    unixNano: undefined,
  },
  {
    name: "a leap day of a year that has none",
    text: "2025-02-29T00:00:00Z",
    unixNano: undefined,
  },
  { name: "month 13", text: "2026-13-01T00:00:00Z", unixNano: undefined },
  { name: "hour 24", text: "2026-11-12T24:00:00Z", unixNano: undefined },
  {
    name: "a space for the T",
    text: "2026-11-12 10:00:00Z",
    unixNano: undefined,
  },
  { name: "empty text", text: "", unixNano: undefined },
];

for (const c of parseCases) {
  test(`parseRFC3339Nano reads ${c.name}`, () => {
    assert.equal(parseRFC3339Nano(c.text), c.unixNano);
  });
}

test("what formatRFC3339 writes, parseRFC3339Nano reads back", () => {
  const at = new Date("2026-11-12T10:00:00.123Z");
  assert.equal(
    parseRFC3339Nano(formatRFC3339(at, { fraction: true })),
    BigInt(at.getTime()) * 1_000_000n,
  );
});
