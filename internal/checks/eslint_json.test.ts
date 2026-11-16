// One table for the one decoder of `eslint --format json`. It holds the cases
// of the two decoders it replaced: the one of lint.existing (messages with a
// severity, a Finding per message) and the one of lint.typed (messages
// without a severity are read too). What each Check makes of the messages is
// tested in its own file.
import assert from "node:assert/strict";
import { test } from "node:test";

import { UnreadableOutput } from "./tool_output.ts";
import { decodeESLintJSON } from "./eslint_json.ts";

interface Case {
  name: string;
  out: string;
  /** want is what the decoder returns; a string says that it throws and starts with it. */
  want: unknown;
  /** requireSeverity is the option of lint.existing; a case without it runs both ways. */
  requireSeverity?: boolean;
}

const message = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    ruleId: "no-unused-vars",
    severity: 2,
    message: "'x' is unused.",
    line: 3,
    column: 7,
    ...extra,
  });

const decoded = (extra: Record<string, unknown> = {}): unknown => ({
  ruleId: "no-unused-vars",
  severity: 2n,
  message: "'x' is unused.",
  line: 3n,
  column: 7n,
  fatal: false,
  ...extra,
});

const cases: Case[] = [
  {
    name: "a result with messages",
    out: `[{"filePath":"/work/src/a.js","messages":[${message()},${message({ ruleId: "eqeqeq", severity: 1, line: 5 })}],"errorCount":1,"warningCount":1}]`,
    want: [
      {
        filePath: "/work/src/a.js",
        messages: [
          decoded(),
          decoded({ ruleId: "eqeqeq", severity: 1n, line: 5n }),
        ],
      },
    ],
  },
  {
    name: "a file without messages",
    out: '[{"filePath":"/work/src/clean.js","messages":[],"suppressedMessages":[],"errorCount":0,"warningCount":0}]',
    want: [{ filePath: "/work/src/clean.js", messages: [] }],
  },
  {
    name: "an empty list is a clean project",
    out: "[]",
    want: [],
  },
  {
    name: "a fatal message has no rule",
    out: `[{"filePath":"/work/src/b.js","messages":[{"ruleId":null,"fatal":true,"severity":2,"message":"Parsing error: Unexpected token )","line":1,"column":8}]}]`,
    want: [
      {
        filePath: "/work/src/b.js",
        messages: [
          decoded({
            ruleId: null,
            fatal: true,
            message: "Parsing error: Unexpected token )",
            line: 1n,
            column: 8n,
          }),
        ],
      },
    ],
  },
  {
    name: "a message without a rule ID that is no parse error",
    out: `[{"filePath":"/work/src/c.js","messages":[{"ruleId":null,"severity":1,"message":"Unused eslint-disable directive.","line":2,"column":1}]}]`,
    want: [
      {
        filePath: "/work/src/c.js",
        messages: [
          decoded({
            ruleId: null,
            severity: 1n,
            message: "Unused eslint-disable directive.",
            line: 2n,
            column: 1n,
          }),
        ],
      },
    ],
  },
  {
    name: "a message whose rule ID is missing reads like one without",
    out: `[{"filePath":"/work/src/c.js","messages":[{"severity":1,"message":"m","line":2,"column":1}]}]`,
    want: [
      {
        filePath: "/work/src/c.js",
        messages: [
          decoded({
            ruleId: null,
            severity: 1n,
            message: "m",
            line: 2n,
            column: 1n,
          }),
        ],
      },
    ],
  },
  {
    name: "a message the project's directives suppressed is no message",
    out: `[{"filePath":"/work/src/d.js","messages":[],"suppressedMessages":[${message({ ruleId: "no-console", message: "silenced" })}]}]`,
    want: [{ filePath: "/work/src/d.js", messages: [] }],
  },
  {
    name: "a message without a severity is read where the Check does not need it",
    out: `[{"filePath":"/work/src/e.js","messages":[{"ruleId":"r","message":"m","line":9,"column":3}]}]`,
    requireSeverity: false,
    want: [
      {
        filePath: "/work/src/e.js",
        messages: [
          decoded({
            ruleId: "r",
            severity: 0n,
            message: "m",
            line: 9n,
            column: 3n,
          }),
        ],
      },
    ],
  },
  {
    name: "a message without a severity is no ESLint output where the Check needs it",
    out: `[{"filePath":"/work/src/e.js","messages":[{"ruleId":"r","message":"m","line":9,"column":3}]}]`,
    requireSeverity: true,
    want: "ESLint printed JSON of another shape",
  },
  {
    name: "a line before the JSON is not a report",
    out: `loading config\n[{"filePath":"/work/a.js","messages":[]}]`,
    want: "ESLint printed no JSON report",
  },
  {
    name: "a line before the JSON is not a report, with a severity required too",
    out: `loading config\n[{"filePath":"/work/a.js","messages":[]}]`,
    requireSeverity: true,
    want: "ESLint printed no JSON report",
  },
  {
    name: "empty output is not JSON",
    out: "",
    want: "ESLint printed no JSON report",
  },
  {
    name: "text is not JSON",
    out: "Oops! Something went wrong!",
    want: "ESLint printed no JSON report",
  },
  {
    name: "a cut-off document is not JSON",
    out: '[{"filePath":"/work/a.js","messages":[{"ruleId":"r","sev',
    want: "ESLint printed no JSON report",
  },
  {
    name: "JSON null says nothing about the project",
    out: "null",
    want: "ESLint printed",
  },
  {
    name: "an object is not the list of files",
    out: '{"results":[]}',
    want: "ESLint printed no JSON report",
  },
  {
    name: "another object is not the list of files",
    out: '{"a":1}',
    want: "ESLint printed no JSON report",
  },
  {
    name: "plain words are not JSON",
    out: "not json",
    want: "ESLint printed no JSON report",
  },
  {
    name: "a list of objects of another shape says nothing about the project",
    out: '[{"file":"a.js","diagnostics":[{"line":1}]}]',
    want: "ESLint printed JSON of another shape",
  },
  {
    name: "a file without a messages list",
    out: '[{"filePath":"/work/a.js"}]',
    want: "ESLint printed JSON of another shape",
  },
  {
    name: "a file whose messages are null",
    out: '[{"filePath":"/work/a.js","messages":null}]',
    want: "ESLint printed JSON of another shape",
  },
  {
    name: "a message without text",
    out: '[{"filePath":"/work/a.js","messages":[{"text":"x"}]}]',
    want: "ESLint printed JSON of another shape",
  },
  {
    name: "a severity of another type",
    out: '[{"filePath":"/work/a.js","messages":[{"message":"x","severity":"error"}]}]',
    want: "ESLint printed",
  },
  {
    name: "a path of another type",
    out: '[{"filePath":7,"messages":[]}]',
    want: "ESLint printed",
  },
  {
    name: "a list of numbers",
    out: "[1]",
    want: "ESLint printed",
  },
  {
    name: "a list of null",
    out: "[null]",
    want: "ESLint printed",
  },
];

for (const c of cases) {
  for (const requireSeverity of c.requireSeverity === undefined
    ? [false, true]
    : [c.requireSeverity]) {
    test(`ESLint JSON: ${c.name} (severity ${requireSeverity ? "required" : "not required"})`, () => {
      const read = (): unknown =>
        decodeESLintJSON(Buffer.from(c.out), { requireSeverity });
      if (typeof c.want === "string") {
        const want = c.want;
        assert.throws(
          read,
          (err: unknown) =>
            err instanceof UnreadableOutput && err.message.startsWith(want),
        );
        return;
      }
      assert.deepEqual(read(), c.want);
    });
  }
}

test("ESLint JSON: an unreadable document carries the sentence for the Report", () => {
  for (const out of ["", "[1]", '[{"file":"a.js"}]']) {
    try {
      decodeESLintJSON(Buffer.from(out), { requireSeverity: false });
      assert.fail(`${JSON.stringify(out)} was read`);
    } catch (err) {
      assert.ok(err instanceof UnreadableOutput);
      assert.match(err.summary, /ESLint|JSON/);
    }
  }
});
