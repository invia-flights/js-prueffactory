import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { marshal } from "../gocompat/json.ts";
import { asGoReport } from "../resultset/goreport.testutil.ts";
import { hostile } from "../resultset/resultsettest/golden.testutil.ts";
import {
  type Reproduction,
  ReproductionShape,
  ReportShape,
  type Set as ResultSet,
  type Snippet,
  SnippetShape,
  type Source,
  SourceShape,
  StatusCompleted,
  type TestAttempt,
  TestAttemptShape,
  type Tool,
  ToolShape,
  TrustUntrusted,
} from "../resultset/types.ts";
import {
  newArtifact,
  newEvidence,
  newExecution,
  newFinding,
  newLimitation,
  newLocation,
  newMetric,
  newService,
  newSet,
  newTestCase,
  zero,
} from "../resultset/zero.ts";
import { fromBase64, goOracle } from "./oracle.testutil.ts";
import { newRedactor, Placeholder } from "./redact.ts";
import { referenceRedact } from "./reference.testutil.ts";

// secret is made up. It is not a real credential.
const secret = "ghp_9fK3mQx7TzLw2VbN8sYcR4dJhP6aEuG1oXiA";

const tool = (fields: Partial<Tool>) => zero<Tool>(ToolShape, fields);
const snippet = (text: string) => zero<Snippet>(SnippetShape, { text });
const repro = (fields: Partial<Reproduction>) =>
  zero<Reproduction>(ReproductionShape, fields);
const attempt = (fields: Partial<TestAttempt>) =>
  zero<TestAttempt>(TestAttemptShape, fields);

function reportJSON(s: ResultSet): string {
  return marshal(s, ReportShape, { indent: "  ", escapeHTML: false }) + "\n";
}

function text(b: Uint8Array | null): string {
  return b === null ? "" : Buffer.from(b).toString("utf8");
}

// A result set that carries the secret in every kind of field a string can sit
// in: plain fields, pointers, slices of strings, nested structs, evidence and
// the content of an artifact.
function leakySet(): ResultSet {
  return newSet({
    source: zero<Source>(SourceShape, { original_path: "/work/" + secret }),
    selection: { ...newSet().selection, only: ["x-" + secret] },
    checks: [
      newExecution({
        id: "e1",
        check_id: "syntax.parse",
        reason: "failed with " + secret,
        command: ["node", "--token=" + secret],
        tool: tool({ name: "tool", version: "v" + secret }),
      }),
    ],
    findings: [
      newFinding({
        id: "f1",
        title: "Title " + secret,
        message: "Message " + secret,
        rule_id: "rule-" + secret,
        expected: secret,
        actual: "got " + secret,
        locations: [
          newLocation({
            path: "src/" + secret + ".js",
            snippet: snippet("const t = '" + secret + "'"),
          }),
        ],
        evidence: [
          newEvidence({
            kind: "tool_output",
            text: "line one\n" + secret + "\n" + secret,
            origin: "gitleaks",
            trust: TrustUntrusted,
          }),
        ],
        reproduction: repro({ rerun_command: ["js-prueffactory", secret] }),
        limitations: ["limit " + secret],
      }),
    ],
    test_cases: [
      newTestCase({
        id: "t1",
        full_title: "suite " + secret,
        suite_path: [secret],
        attempts: [attempt({ error: "boom " + secret })],
      }),
    ],
    metrics: [newMetric({ id: "m1", name: "name", reason: secret, unit: "u" })],
    limitations: [
      newLimitation({
        reason_code: "findings_cut",
        message: "msg " + secret,
        path: secret,
      }),
    ],
    artifacts: [
      newArtifact({
        id: "a1",
        path: "artifacts/a.txt",
        content: Buffer.from(
          "token=" + secret + "\nand again " + secret + "\n",
        ),
      }),
      newArtifact({
        id: "a2",
        path: "artifacts/clean.txt",
        content: Buffer.from("nothing to see\n"),
      }),
    ],
  });
}

describe("Redactor.apply", () => {
  // Go: TestRedactsEveryKindOfFieldAndArtifactContent
  test("redacts every kind of field and the artifact content", () => {
    const r = newRedactor();
    r.add(secret);
    const set = leakySet();

    const n = r.apply(set);

    assert.ok(
      !reportJSON(set).includes(secret),
      "the secret is still in the result set",
    );
    for (const a of set.artifacts) {
      assert.ok(
        !text(a.content).includes(secret),
        `the secret is still in ${a.id}`,
      );
    }
    assert.equal(
      text(set.artifacts[0]?.content ?? null),
      "token=[REDACTED]\nand again [REDACTED]\n",
    );
    assert.equal(set.artifacts[0]?.redacted, true);
    assert.equal(set.artifacts[1]?.redacted, false);
    // 1 source path + 1 selection + 3 execution + 11 in the Finding (evidence
    // counts twice) + 3 in the test case + 1 in the metric + 2 in the
    // limitation + 2 in the artifact.
    assert.equal(n, 1 + 1 + 3 + 11 + 3 + 1 + 2 + 2);
    assert.equal(set.findings[0]?.title, "Title [REDACTED]");
    assert.equal(
      set.findings[0].evidence[0]?.text,
      "line one\n[REDACTED]\n[REDACTED]",
    );
  });

  // Go: TestEnumValuesAndIdentifiersAreLeftAlone
  test("leaves enum values alone", () => {
    // A value that equals an enum word must not break the report.
    const r = newRedactor();
    r.add("completed");
    const set = newSet({
      checks: [
        newExecution({
          id: "e1",
          status: StatusCompleted,
          reason: "it completed",
        }),
      ],
    });
    r.apply(set);
    assert.equal(set.checks[0]?.status, StatusCompleted);
    assert.equal(set.checks[0].reason, "it [REDACTED]");
  });

  // Spec 20, ticket 04: `.env` holds AUTH_LEVEL=high and KEY_ROTATION=critical.
  // The words are registered, and the advisory severity and the dependency
  // scope of a Finding, whose values the schema fixes, stay as they are with
  // add, with addTextOnly and with a value of the scope's word. The Evidence
  // text is a text field and is replaced.
  test("leaves advisory_severity and dependency_scope alone, also when a registered value equals the word", () => {
    const r = newRedactor();
    r.add("high");
    r.addTextOnly("critical");
    r.add("prod");
    r.addTextOnly("moderate");
    const set = newSet({
      findings: [
        newFinding({
          id: "f1",
          check_id: "security.dependencies",
          advisory_severity: "high",
          dependency_scope: "prod",
          evidence: [
            newEvidence({
              kind: "advisory_severity",
              text: "high",
              origin: "osv-scanner",
              trust: TrustUntrusted,
            }),
          ],
        }),
        newFinding({
          id: "f2",
          check_id: "security.dependencies",
          advisory_severity: "critical",
          dependency_scope: "unknown",
        }),
        newFinding({
          id: "f3",
          check_id: "security.dependencies",
          advisory_severity: "moderate",
          dependency_scope: "dev",
        }),
      ],
    });

    r.apply(set);

    assert.deepEqual(
      set.findings.map((f) => [f.advisory_severity, f.dependency_scope]),
      [
        ["high", "prod"],
        ["critical", "unknown"],
        ["moderate", "dev"],
      ],
    );
    assert.equal(set.findings[0]?.evidence[0]?.text, Placeholder);
  });

  // Go: TestNothingToRedactChangesNothing
  test("changes nothing when there is nothing to redact", () => {
    const set = leakySet();
    const before = reportJSON(set);
    const n = newRedactor().apply(set);
    assert.equal(n, 0);
    assert.equal(reportJSON(set), before);
    assert.equal(set.artifacts[0]?.redacted, false);
  });

  // Go: TestJSONEscapedFormInArtifacts
  test("finds the JSON-escaped form of a value inside a JSON artifact", () => {
    const v = 'pa"ss\\word-12345';
    const r = newRedactor();
    r.add(v);
    const set = newSet({
      artifacts: [
        newArtifact({
          id: "a1",
          path: "artifacts/a.json",
          content: Buffer.from('{"p":"pa\\"ss\\\\word-12345"}'),
        }),
      ],
    });
    const n = r.apply(set);
    assert.equal(text(set.artifacts[0]?.content ?? null), '{"p":"[REDACTED]"}');
    assert.equal(n, 1);
  });

  // Go: TestTextOnlyValuesAreNotReplacedInsideIdentifierFields
  test("does not replace a text-only value inside identifier fields", () => {
    // A value that came from an environment, not from a scan, can be an
    // ordinary word. It is replaced in the texts of the Report but never
    // inside the fields that identify a thing: a path, a rule, a Check, a
    // Service, an image.
    const word = "billing";
    const r = newRedactor();
    r.addTextOnly(word);
    const set = newSet({
      services: [
        newService({
          family: "postgres",
          compose_service: word + "-db",
          image: "registry/" + word + ":1",
          declared_image: word + "/db:17",
          context_ids: ["C-1"],
          reason: "log of " + word,
        }),
      ],
      checks: [
        newExecution({
          id: "e1",
          check_id: "x." + word,
          reason: "ran " + word,
        }),
      ],
      findings: [
        newFinding({
          id: "f1",
          check_id: "x." + word,
          rule_id: word + "-rule",
          title: "uses " + word,
          message: "the " + word + " module",
          locations: [
            newLocation({
              path: "src/" + word + "/index.js",
              snippet: snippet(word + "()"),
            }),
          ],
          evidence: [newEvidence({ kind: "k", text: "in " + word })],
        }),
      ],
      limitations: [
        newLimitation({
          reason_code: "findings_cut",
          message: "about " + word,
          path: "src/" + word,
        }),
      ],
      artifacts: [
        newArtifact({
          id: "a1",
          path: "artifacts/" + word + ".txt",
          content: Buffer.from("a " + word),
        }),
      ],
    });

    const n = r.apply(set);

    const sv = set.services[0];
    const f = set.findings[0];
    assert.ok(sv !== undefined && f !== undefined);
    assert.equal(sv.compose_service, word + "-db");
    assert.equal(sv.image, "registry/" + word + ":1");
    assert.equal(sv.declared_image, word + "/db:17");
    assert.equal(set.checks[0]?.check_id, "x." + word);
    assert.equal(f.check_id, "x." + word);
    assert.equal(f.rule_id, word + "-rule");
    assert.equal(f.locations[0]?.path, "src/" + word + "/index.js");
    assert.equal(set.limitations[0]?.path, "src/" + word);
    assert.equal(set.artifacts[0]?.path, "artifacts/" + word + ".txt");
    const texts: Record<string, string | null | undefined> = {
      "service reason": sv.reason,
      "execution reason": set.checks[0].reason,
      title: f.title,
      message: f.message,
      snippet: f.locations[0].snippet?.text,
      evidence: f.evidence[0]?.text,
      limitation: set.limitations[0].message,
      artifact: text(set.artifacts[0].content ?? null),
    };
    for (const [name, got] of Object.entries(texts)) {
      assert.ok(
        typeof got === "string" &&
          !got.includes(word) &&
          got.includes(Placeholder),
        `${name} = ${String(got)}, want the value redacted`,
      );
    }
    assert.equal(n, 8);
  });

  // Go: TestAValueAddedAsASecretIsReplacedInIdentifierFieldsToo
  test("replaces a value added as a secret in identifier fields too", () => {
    // Whatever a scan found is a secret wherever it sits, a path included.
    const r = newRedactor();
    r.addTextOnly(secret);
    r.add(secret); // found by a scan as well: the stronger claim wins
    const set = newSet({
      findings: [
        newFinding({
          locations: [newLocation({ path: "src/" + secret + ".js" })],
        }),
      ],
    });
    r.apply(set);
    assert.equal(set.findings[0]?.locations[0]?.path, "src/[REDACTED].js");
    assert.equal(r.len(), 1);
  });
});

describe("Redactor.string", () => {
  // Go: TestShortOrEmptyValuesAreIgnored
  test("ignores short or empty values", () => {
    const r = newRedactor();
    r.add("", "a", "abc");
    assert.deepEqual(r.string("a b abc c"), ["a b abc c", 0]);
  });

  // Go: TestLongerValueWinsOverItsPrefix
  test("replaces a longer value before its prefix", () => {
    const r = newRedactor();
    r.add("token-abcdef", "token-abcdef-extended-part");
    assert.deepEqual(
      r.string("x token-abcdef-extended-part y token-abcdef z"),
      ["x [REDACTED] y [REDACTED] z", 2],
    );
  });

  test("measures the minimum length in UTF-8 bytes, as Go's len does", () => {
    const r = newRedactor();
    const twoUmlauts = "\u00E4\u00F6"; // 2 characters, 4 bytes
    r.add(twoUmlauts, "\u00E9"); // the second is 2 bytes: too short
    assert.equal(r.len(), 1);
    assert.deepEqual(r.string("x" + twoUmlauts + "\u00E9"), [
      "x[REDACTED]\u00E9",
      1,
    ]);
  });
});

// The word rule (spec 21, finding S9): a text-only value shorter than 8 bytes,
// such as the admin of ADMIN_PASSWORD=admin, is replaced only as a whole word.
describe("the word rule for short text-only values", () => {
  test("administrator stays intact and the word admin is replaced, also next to punctuation", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "admin");
    assert.deepEqual(r.string("administrator"), ["administrator", 0]);
    assert.deepEqual(r.string("the administrator is admin"), [
      "the administrator is [REDACTED]",
      1,
    ]);
    assert.deepEqual(r.string("(admin), user=admin; admin."), [
      "([REDACTED]), user=[REDACTED]; [REDACTED].",
      3,
    ]);
    assert.deepEqual(r.string("admin"), ["[REDACTED]", 1]);
    assert.deepEqual(r.string("xadmin admin1"), ["xadmin admin1", 0]);
  });

  test("a digit or a letter beside it, also a non-ASCII letter, keeps the word", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "admin");
    assert.deepEqual(r.string("admin2 2admin adminä äadmin"), [
      "admin2 2admin adminä äadmin",
      0,
    ]);
    // A letter of 2 and 3 bytes before the value keeps the word, an emoji
    // and an invalid byte do not.
    assert.deepEqual(r.string("éadmin 中admin"), ["éadmin 中admin", 0]);
    assert.deepEqual(r.string("\u{1F600}admin admin\u{1F600}"), [
      "\u{1F600}[REDACTED] [REDACTED]\u{1F600}",
      2,
    ]);
    assert.deepEqual(r.bytes(Buffer.from([0xff, ...Buffer.from("admin")])), [
      Buffer.concat([Buffer.from([0xff]), Buffer.from("[REDACTED]")]),
      1,
    ]);
    // A JSON escape is no letter: the backslash ends the word.
    assert.deepEqual(r.string("admin\\u00e4"), ["[REDACTED]\\u00e4", 1]);
  });

  test("a bytes artifact follows the same rule", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "admin");
    const [out, n] = r.bytes(Buffer.from("administrator admin\n"));
    assert.equal(Buffer.from(out).toString(), "administrator [REDACTED]\n");
    assert.equal(n, 1);
  });

  test("a value of 8 bytes or more is replaced inside a longer string", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "hunterab");
    assert.deepEqual(r.string("xhunterabx"), ["x[REDACTED]x", 1]);
  });

  test("a word of 7 letters is still a whole-word value", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "hunters");
    assert.deepEqual(r.string("xhunterss hunters"), [
      "xhunterss [REDACTED]",
      1,
    ]);
  });

  test("a short value with a digit or a symbol is no word and is replaced inside longer strings", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "hunter2");
    r.addTextOnlyFrom("env", "p@ss");
    assert.deepEqual(r.string("mysql -phunter2 userhunter2x"), [
      "mysql -p[REDACTED] user[REDACTED]x",
      2,
    ]);
    assert.deepEqual(r.string("xp@ssx"), ["x[REDACTED]x", 1]);
  });

  test("a whole-word value stays a whole word behind a JSON escape and a percent-encoded byte", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "admin");
    assert.deepEqual(r.string('{"log":"user\\nadmin\\tadmin\\u0020admin"}'), [
      '{"log":"user\\n[REDACTED]\\t[REDACTED]\\u0020[REDACTED]"}',
      3,
    ]);
    assert.deepEqual(r.string("?u=x%20admin&v=%2Fadmin"), [
      "?u=x%20[REDACTED]&v=%2F[REDACTED]",
      2,
    ]);
    assert.deepEqual(r.string("administrator\\nadministrator"), [
      "administrator\\nadministrator",
      0,
    ]);
  });

  test("a value of any length from gitleaks or .npmrc is replaced inside a longer string", () => {
    const r = newRedactor();
    r.addFrom("gitleaks", "tok1");
    r.addFrom(".npmrc", "abcde");
    assert.deepEqual(r.string("https://h/tok1/x?k=abcdefg"), [
      "https://h/[REDACTED]/x?k=[REDACTED]fg",
      2,
    ]);
  });

  test("a shorter value that ends where a refused longer one ends still matches", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "xadmin");
    r.addFrom("scan", "dmin");
    assert.deepEqual(r.string("a xadmin b"), ["a [REDACTED] b", 1]);
    assert.deepEqual(r.string("xadmins"), ["xa[REDACTED]s", 1]);
  });

  test("a value that both a scan and an env file named is replaced everywhere", () => {
    const r = newRedactor();
    r.addTextOnlyFrom("env", "admin");
    r.addFrom("gitleaks", "admin");
    assert.deepEqual(r.string("administrator"), ["[REDACTED]istrator", 1]);
  });
});

// The Go build replaced one spelling after the other, longest first, and a
// placeholder it had just written could start a new match. Spec 21 (finding
// S3, S9, S10) replaces every spelling in one pass and merges matches that
// overlap or touch into one placeholder; the entries of the oracle whose
// answer changed are dropped and the tests state the new answers here.
describe("replacements next to the Go build", () => {
  const values = [
    "s3cr3t-v\u00E4lue",
    "\u{1F600}\u{1F600}",
    "abab",
    "token-abcdef",
    "token-abcdef-extended",
    "[REDACTED]x",
    "ACTED]",
  ];

  test("the spellings of a value, longest first by bytes", () => {
    const r = newRedactor();
    r.add('p@ss"w&rd<1234>');
    assert.deepEqual(r.forms(true), [
      'p@ss\\"w\\u0026rd\\u003C1234\\u003E', // an encoder with HTML escaping, upper-case hex
      'p@ss\\"w\\u0026rd\\u003c1234\\u003e', // the same with lower-case hex
      "p%40ss%22w%26rd%3C1234%3E", // inside a URL
      "cEBzcyJ3JnJkPDEyMzQ+", // base64 of the whole value
      'p@ss\\"w&rd<1234>', // JSON.stringify
      'p@ss"w&rd<1234>', // as is
    ]);
  });

  test("a text-only value has no base64 spelling and an identifier field sees only the other values", () => {
    const r = newRedactor();
    r.add("abcd");
    r.addTextOnly("tab\there-123");
    assert.deepEqual(r.forms(true), ["YWJjZA==", "abcd"]);
    assert.deepEqual(r.forms(false), [
      "tab%09here-123",
      "tab\\there-123", // JSON.stringify
      "tab\there-123", // as is
      "YWJjZA==",
      "abcd",
    ]);
  });

  test("a value that is not UTF-8 is replaced as bytes, as base64 and in its JSON spelling", () => {
    const r = newRedactor();
    r.add(Buffer.from([0xff, 0x61, 0x62, 0x63, 0x64, 0xfe]));
    const [out, n] = r.bytes(
      Buffer.from(
        '{"a":"\\ufffdabcd\\ufffd","b":"/2FiY2T+"}\n' + "x\xffabcd\xfe",
        "latin1",
      ),
    );
    assert.equal(n, 3);
    assert.equal(
      Buffer.from(out).toString("latin1"),
      '{"a":"[REDACTED]","b":"[REDACTED]"}\nx[REDACTED]',
    );
  });

  test("strings with multi-byte characters around and inside the values", () => {
    const r = newRedactor();
    r.add(...values);
    // The entries the Go build answered differently were dropped from its
    // oracle: a placeholder is not matched again, and touching matches are
    // one stretch.
    const changed: [string, string, number][] = [
      ["\u00E4s3cr3t-v\u00E4lue\u00F6", "\u00E4[REDACTED]\u00F6", 1],
      ["\u{1F600}".repeat(5), "[REDACTED]", 1],
      ["ababab abababab", "[REDACTED] [REDACTED]", 2],
      [
        "x token-abcdef-extended y token-abcdef z",
        "x [REDACTED] y [REDACTED] z",
        2,
      ],
      [
        "\u{1F600}s3cr3t-v\u00E4lue\u{1F600} s3cr3t-v\\u00e4lue",
        "\u{1F600}[REDACTED]\u{1F600} s3cr3t-v\\u00e4lue",
        1,
      ],
      ["[REDACTED]x and [REDACTED]", "[REDACTED] and [RED[REDACTED]", 2],
    ];
    for (const [text, out, n] of changed) {
      assert.deepEqual(r.string(text), [out, n], JSON.stringify(text));
    }
    for (const c of goOracle.strings) {
      assert.deepEqual(r.string(c.Text), [c.Out, c.N], JSON.stringify(c.Text));
    }
  });

  test("bytes: the same byte ranges, invalid UTF-8 around the values included", () => {
    const r = newRedactor();
    r.add(...values);
    const changed: [Buffer, Buffer, number][] = [
      [
        Buffer.concat([
          Buffer.from([0xff]),
          Buffer.from("s3cr3t-v\u00E4lue"),
          Buffer.from([0xfe]),
        ]),
        Buffer.concat([
          Buffer.from([0xff]),
          Buffer.from(Placeholder),
          Buffer.from([0xfe]),
        ]),
        1,
      ],
      [
        Buffer.concat([
          Buffer.from("\u{1F600}\u{1F600}"),
          Buffer.from([0xf0, 0x9f, 0x98]), // a cut emoji stays
        ]),
        Buffer.concat([
          Buffer.from(Placeholder),
          Buffer.from([0xf0, 0x9f, 0x98]),
        ]),
        1,
      ],
      [
        Buffer.concat([Buffer.from([0xe4]), Buffer.from("s3cr3t-v\u00E4lue")]),
        Buffer.concat([Buffer.from([0xe4]), Buffer.from(Placeholder)]),
        1,
      ],
      [
        Buffer.from('{"v":"s3cr3t-v\u00E4lue"}'),
        Buffer.from('{"v":"[REDACTED]"}'),
        1,
      ],
    ];
    for (const [input, want, count] of changed) {
      const [out, n] = r.bytes(input);
      assert.equal(n, count, input.toString("base64"));
      assert.ok(
        Buffer.from(out).equals(want),
        `${input.toString("base64")}: ${Buffer.from(out).toString("base64")}`,
      );
    }
    for (const c of goOracle.bytes) {
      const input = fromBase64(c.In);
      const [out, n] = r.bytes(input);
      assert.equal(n, c.N, c.In);
      assert.ok(
        Buffer.from(out).equals(fromBase64(c.Out)),
        `${c.In}: ${Buffer.from(out).toString("base64")}, Go ${c.Out}`,
      );
      if (n === 0) {
        assert.equal(out, input, "nothing matched: the same bytes back");
      }
    }
  });

  test("a secret next to multi-byte characters is replaced at the same byte range", () => {
    const r = newRedactor();
    r.add("s3cr3t-v\u00E4lue");
    const before = Buffer.from([0xf0, 0x9f, 0x98]); // a cut emoji
    const after = Buffer.from("\u00F6\u{1F600}", "utf8");
    const value = Buffer.from("s3cr3t-v\u00E4lue", "utf8");
    const [out, n] = r.bytes(Buffer.concat([before, value, after]));
    assert.equal(n, 1);
    assert.ok(
      Buffer.from(out).equals(
        Buffer.concat([before, Buffer.from(Placeholder), after]),
      ),
    );
  });
});

const hostileGolden = new URL(
  "../writer/testdata/golden/hostile/",
  import.meta.url,
);

// The hostile golden set (finalized, with its evidence and passed-tests
// artifacts), redacted with values that sit in texts, identifiers, closed
// fields, multi-byte runs and artifact bytes, gives the report.json and the
// artifact bytes the Go build gave, except where values touch: the Go build
// wrote one placeholder per match, a run of them for a run of the emoji value;
// since spec 21 (finding S9) a stretch of touching matches is one placeholder
// and one redaction. The tests state that change themselves: they collapse the
// runs of the recorded text, the oracle entries stay as recorded. A run of the
// emoji value (three emoji) whose length is not a multiple of three used to
// keep its last emoji; the matches of one run overlap, so now it is all gone.
describe("the hostile golden set, redacted", () => {
  const oneForATouchingRun = (s: string): string =>
    s.replaceAll(/(?:\[REDACTED\]){2,}\u{1F600}?/gu, Placeholder);

  const redacted = () => {
    const s = hostile();
    const r = newRedactor();
    r.addFrom(
      "gitleaks",
      "a|b.js",
      "\u{1F600}\u{1F600}\u{1F600}",
      "cdef0123",
      "test/a.js",
    );
    r.addTextOnlyFrom(
      ".env",
      "line2\ttabbed",
      "alert(1)",
      "scripts.test",
      "<b>html</b>",
      "C-0002",
      "tool_output",
      "node --check",
      "``double``",
      "not a list",
    );
    const count = r.apply(s);
    return { s, r, count };
  };

  test("report.json and the count", () => {
    const { s, count } = redacted();
    // The Go build counted 1,723 matches; 884 stretches are left.
    assert.equal(count, 884);
    // The Go build wrote the schema 0.4.0, which has no in_documentation.
    assert.equal(
      asGoReport(reportJSON(s)),
      oneForATouchingRun(goOracle.hostile.report),
    );
  });

  test("artifact bytes and redacted flags", () => {
    const { s } = redacted();
    assert.deepEqual(
      s.artifacts.map((a) => ({
        Path: a.path,
        Redacted: a.redacted,
        Content: Buffer.from(a.content ?? []).toString("base64"),
      })),
      goOracle.hostile.artifacts.map((a) => ({
        ...a,
        Content: Buffer.from(
          oneForATouchingRun(fromBase64(a.Content).toString("latin1")),
          "latin1",
        ).toString("base64"),
      })),
    );
  });

  test("the redacted parts are exactly where the golden report held the values", () => {
    const { s } = redacted();
    const golden = reportJSON(hostile()).split("\n");
    const got = reportJSON(s).split("\n");
    assert.equal(got.length, golden.length);
    let changed = 0;
    for (let i = 0; i < got.length; i++) {
      if (got[i] === golden[i]) {
        continue;
      }
      changed++;
      const flag =
        golden[i]?.trim() === '"redacted": false,' &&
        got[i]?.trim() === '"redacted": true,';
      assert.ok(
        flag || got[i]?.includes(Placeholder),
        `line ${String(i + 1)}: ${String(got[i])}`,
      );
    }
    assert.ok(changed > 0);
  });

  test("each artifact is the golden file with the values replaced byte-wise", () => {
    const { s, r } = redacted();
    const forms = r.forms(false).map((f) => Buffer.from(f, "utf8"));
    for (const a of s.artifacts) {
      const [want] = referenceRedact(
        readFileSync(new URL(a.path, hostileGolden)),
        forms,
      );
      assert.ok(want.equals(Buffer.from(a.content ?? [])), a.path);
    }
  });

  test("explain", () => {
    const { r } = redacted();
    assert.deepEqual(
      r.explain([
        "/findings/0/title: x",
        "/findings/0/locations/0/path: y",
        "/findings/1/locations/0/path: y",
        "/findings/0/evidence: z",
        "/test_cases/0: w",
        "/artifacts/1/content: q",
        "/run/status: v",
        "no pointer",
        "/findings/0/evidence/0/text: a",
        "/findings/0/evidence/1/text: a",
      ]),
      // The last line counts replacements per source: gitleaks had 1,699
      // matches, 860 stretches are left.
      [
        ...goOracle.hostile.explain.slice(0, -1),
        "redaction replaced values registered by: .env (24 replacements), gitleaks (860 replacements)",
      ],
    );
  });
});
