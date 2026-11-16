// Event files for the Seam A tests of the test event stream (spec 15, ticket
// 18): what the reporter of a runner writes into its volume, built in memory
// and handed to the stand-in docker as the file `docker cp` copies out.
import type { Scenario } from "../testkit/docker.testutil.ts";

/** The test file the events name, as the reporter writes it. */
export const eventTestFile = "/work/test/math.test.js";

/** eventsFilePath is where the reporter's event file is in the container. */
export const eventsFilePath = "/jspf-out/events.jsonl";

function line(e: Record<string, unknown>): string {
  return JSON.stringify(e) + "\n";
}

/** foundLine announces test number i. */
export function foundLine(i: number): string {
  return line({
    ev: "found",
    id: i,
    file: eventTestFile,
    title: `test ${String(i)}`,
    fullTitle: `generated suite test ${String(i)} passes`,
    suitePath: ["generated suite"],
    focused: false,
  });
}

/** resultLine is the passing result of test number i. */
export function resultLine(i: number): string {
  return line({
    ev: "result",
    id: i,
    outcome: "passed",
    duration: 1,
    err: null,
    file: eventTestFile,
    title: `test ${String(i)}`,
    fullTitle: `generated suite test ${String(i)} passes`,
    suitePath: ["generated suite"],
  });
}

/** failedResultLine is the failing result of test number i. */
export function failedResultLine(i: number): string {
  return line({
    ev: "result",
    id: i,
    outcome: "failed",
    duration: 1,
    err: {
      name: "AssertionError",
      message: "expected 1 to equal 2",
      stack: `AssertionError: expected 1 to equal 2\n    at Context.<anonymous> (${eventTestFile}:4:10)`,
    },
    file: eventTestFile,
    title: `test ${String(i)}`,
    fullTitle: `generated suite test ${String(i)} passes`,
    suitePath: ["generated suite"],
  });
}

/** endLine is the end event of a run that finished. */
export const endLine = line({ ev: "end" });

/**
 * passingTests is the event file of `count` passing tests from number
 * `first` on, one found line and one result line each.
 */
export function passingTests(count: number, first = 1): Buffer {
  const parts: string[] = [];
  for (let i = first; i < first + count; i++) {
    parts.push(foundLine(i), resultLine(i));
  }
  return Buffer.from(parts.join(""));
}

/** wholeRun is the event file of a finished run of `count` passing tests. */
export function wholeRun(count: number): Buffer {
  return Buffer.concat([passingTests(count), Buffer.from(endLine)]);
}

/**
 * eventFileOf answers the container the tool copies the event file of the
 * package's first Suite out of with the given file. `run` is the number of a
 * repeat run, or null for the first run.
 */
export function eventFileOf(
  bytes: Uint8Array,
  run: number | null = null,
): NonNullable<Scenario["containers"]>[number] {
  const suffix = run === null ? "" : `-run${String(run)}`;
  return {
    match: { name: `events-c-0002${suffix}` },
    files: { [eventsFilePath]: bytes },
  };
}
