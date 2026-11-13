// quality.suppressions reads comments, not lines (spec 19, ticket 29, finding
// L9): in a JavaScript or TypeScript file a directive counts only inside a
// comment, a block comment may span lines, and string, template and regular
// expression literals hold no directive. Every test runs the native Check on a
// small project without Docker and looks at the Suppression counts of the Result.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { Applicable } from "../resultset/types.ts";
import "./all.ts";
import { impl, projectContext, runCheck, tempDir } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { suppressionKinds } from "./quality_suppressions.ts";
import {
  directiveKinds,
  eslintRuleOffKind,
} from "./quality_suppressions_scan.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";

async function runSuppressions(
  t: TestContext,
  files: Record<string, string>,
): Promise<Result> {
  const root = tempDir(t);
  writeFiles(root, { "package.json": '{"name":"p"}', ...files });
  const proj = discover(root);
  const context = projectContext(proj);
  assert.deepEqual(impl("quality.suppressions").applicability(proj, context), [
    Applicable,
    "",
  ]);
  return runCheck(
    "quality.suppressions",
    new Input({
      project: proj,
      context,
      snapshotDir: root,
      originalPath: root,
    }),
  );
}

function counts(res: Result): Map<string, number> {
  assert.ok(res.inventory, "no Inventory contribution");
  const m = new Map<string, number>();
  for (const s of res.inventory.suppressions) {
    const key = `${s.kind} in ${s.file_class}`;
    m.set(key, (m.get(key) ?? 0) + s.count);
  }
  return m;
}

async function countsOf(
  t: TestContext,
  files: Record<string, string>,
): Promise<Map<string, number>> {
  return counts(await runSuppressions(t, files));
}

test("a directive on the second line of a block comment counts once", async (t) => {
  const got = await countsOf(t, {
    "src/a.js": "/*\n  eslint-disable no-console\n*/\nconsole.log(1);\n",
  });

  assert.deepEqual(got, new Map([["eslint-disable in source", 1]]));
});

test("a block comment counts a directive after a leading star on a later line and not prose", async (t) => {
  const got = await countsOf(t, {
    "src/a.ts":
      "/**\n * Why this is here.\n * @ts-expect-error legacy\n * says eslint-disable-next-line in prose\n */\n" +
      "/* prose first\n eslint-disable no-console\n*/\n",
  });

  assert.deepEqual(got, new Map([["@ts-expect-error in source", 1]]));
});

test("an ESLint config comment that switches a rule off is an eslint rule off Suppression", async (t) => {
  const got = await countsOf(t, {
    "src/a.js":
      '/* eslint no-debugger: "off" */\n' +
      "/* eslint no-debugger: 0 */\n" +
      "/*eslint eqeqeq: [0, 'always'], no-console: 'off'*/\n" +
      '/* eslint\n  semi: ["off"] */\n' +
      '/* eslint no-debugger: "error" */\n' +
      "/* eslint no-debugger: 2, eqeqeq: [1] */\n" +
      "/* eslint eqeqeq: 0.5 */\n" +
      '// eslint no-debugger: "off"\n' +
      "/* eslint-env node */\n" +
      "/* eslint-enable */\n" +
      "const s = '/* eslint no-debugger: 0 */';\n",
  });

  assert.deepEqual(got, new Map([["eslint rule off in source", 4]]));
});

test("a v8 ignore comment is a Suppression of its own kind", async (t) => {
  const got = await countsOf(t, {
    "src/a.js":
      "/* v8 ignore next */\n" +
      "/* v8 ignore next 3 */\n" +
      "/* v8 ignore start */\n" +
      "/* v8 ignore stop */\n" +
      "// v8 ignore file\n" +
      "/* v8 ignore else */\n" +
      "/* v8 ignorance */\n" +
      "const s = '/* v8 ignore next */';\n",
    "test/a.test.js": "/* v8 ignore next */\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["v8 ignore in source", 5],
      ["v8 ignore in test_code", 1],
    ]),
  );
});

test("biome-ignore-end is not a Suppression, its start forms are", async (t) => {
  const got = await countsOf(t, {
    "src/a.ts":
      "// biome-ignore lint/a: x\n// biome-ignore-all lint\n// biome-ignore-start lint\n// biome-ignore-end lint\n",
  });

  assert.deepEqual(got, new Map([["biome-ignore in source", 3]]));
});

test("a directive inside a string, a template literal or a regular expression is no comment", async (t) => {
  const got = await countsOf(t, {
    "src/a.js":
      'const a = "// eslint-disable-line";\n' +
      "const b = `\n// @ts-ignore\n${'// nosemgrep'} // @ts-nocheck\n`;\n" +
      "const c = '/* eslint-disable */';\n" +
      "const d = /\\/\\/ @ts-ignore/;\n" +
      "const e = /[/*]/g; // eslint-disable-line no-undef\n" +
      "const f = 'it\\'s' + \"// c8 ignore next\"; // @ts-expect-error\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["eslint-disable in source", 1],
      ["@ts-expect-error in source", 1],
    ]),
  );
});

test("a comment after a template expression, a division and a regular expression still counts", async (t) => {
  const got = await countsOf(t, {
    "src/a.ts":
      "const a = `x${b}y`; // eslint-disable-line\n" +
      "const c = d / e; // @ts-ignore\n" +
      "const g = (h) / 2 / i; // nosemgrep\n" +
      "const j = k.l / m /* c8 ignore next */;\n" +
      "return /re/.test(n); // gitleaks:allow\n" +
      "const o = <div>x</div>; // jscpd:ignore-start\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
      ["nosemgrep in source", 1],
      ["c8 ignore in source", 1],
      ["gitleaks:allow in source", 1],
      ["jscpd:ignore-start in source", 1],
    ]),
  );
});

test("a quote in the text of a JSX element does not hide a comment after it", async (t) => {
  const got = await countsOf(t, {
    "src/a.tsx":
      "export const a = <p>don't</p>; // eslint-disable-line\n" +
      'export const b = <p>it\'s "fine"</p>;\n' +
      "// eslint-disable-next-line no-console\n" +
      "console.log(1);\n" +
      "export const c = <p>can't</p> /* @ts-ignore */;\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["eslint-disable in source", 2],
      ["@ts-ignore in source", 1],
    ]),
  );
});

test("a slash after ++ or -- divides, and a comment after it still counts", async (t) => {
  const got = await countsOf(t, {
    "src/a.ts":
      "i++ / 2; // @ts-ignore\n" +
      "const y = x-- /2 // eslint-disable-line\n" +
      "const z = [1, 2][i] / 2 / 3; // nosemgrep\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["@ts-ignore in source", 1],
      ["eslint-disable in source", 1],
      ["nosemgrep in source", 1],
    ]),
  );
});

test("a slash after the parenthesis of if, while and for starts a regular expression, after any other it divides", async (t) => {
  const got = await countsOf(t, {
    "src/a.js":
      'if (ok) /"/.test(s); // eslint-disable-line\n' +
      "while (ok) /'/.test(s); // @ts-ignore\n" +
      "const d = (a + b) / 2 / (c) / 'x'; // nosemgrep\n" +
      "const e = fn(a) / 2 / 3; // c8 ignore next\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
      ["nosemgrep in source", 1],
      ["c8 ignore in source", 1],
    ]),
  );
});

test("a file in which the scanner had to guess never counts less than the line match", async (t) => {
  const got = await countsOf(t, {
    // A slash after a closing brace may start a regular expression; read as
    // a division here, its quote opens a string that the line end closes.
    "src/a.js":
      'if (ok) {}\n/"/.test(s); // eslint-disable-line\n' +
      "const s = '// @ts-ignore';\n",
    // A file without a guess drops the directive in the string.
    "src/b.js": "const s = '// c8 ignore next';\n",
  });

  assert.deepEqual(
    got,
    new Map([
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
    ]),
  );
});

// What a hostile file counts: the scanner's answer, or, for a file that it
// cannot read to the end, the line match's answer.
const hostile: {
  name: string;
  files: Record<string, string>;
  want: [string, number][];
}[] = [
  {
    name: "an unterminated block comment",
    files: {
      "src/a.js": "// eslint-disable\n/* never closed\n// @ts-ignore\n",
    },
    want: [
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
    ],
  },
  {
    name: "an unterminated template literal with a nested expression",
    files: {
      "src/a.js": "// eslint-disable\nconst a = `x ${ `y ${ z\n// @ts-ignore\n",
    },
    want: [
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
    ],
  },
  {
    name: "a regular expression literal that holds a block comment opener",
    files: {
      "src/a.js":
        "const a = /\\/*/; // eslint-disable-line\nconst b = /a\\/*b/g; // @ts-ignore\n",
    },
    want: [
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
    ],
  },
  {
    name: "a division that looks like a regular expression",
    files: {
      "src/a.js":
        "const a = x / y; // eslint-disable-line\nconst b = x / y / z; // @ts-ignore\n",
    },
    want: [
      ["eslint-disable in source", 1],
      ["@ts-ignore in source", 1],
    ],
  },
  {
    name: "a single line of 10 MiB",
    files: { "src/a.js": "// eslint-disable " + "x".repeat(10 << 20) + "\n" },
    want: [["eslint-disable in source", 1]],
  },
  {
    name: "a single line of 10 MiB of code",
    files: {
      "src/a.js": "a=1;".repeat((10 << 20) >> 2) + " // eslint-disable\n",
    },
    want: [["eslint-disable in source", 1]],
  },
  {
    name: "template expressions nested 1,000 deep",
    files: {
      "src/a.js":
        "const a = " +
        "`${".repeat(1000) +
        "1" +
        "}`".repeat(1000) +
        "; // eslint-disable-line\n",
    },
    want: [["eslint-disable in source", 1]],
  },
  {
    name: "template expressions opened 100,000 deep and never closed",
    files: { "src/a.js": "// eslint-disable\n" + "`${".repeat(100_000) + "\n" },
    want: [["eslint-disable in source", 1]],
  },
  {
    name: "a million block comments",
    files: { "src/a.js": "/**/".repeat(1_000_000) + "// eslint-disable\n" },
    want: [["eslint-disable in source", 1]],
  },
  {
    name: "a million lines in one block comment",
    files: { "src/a.js": "/*\n" + " *\n".repeat(1_000_000) + "*/\n" },
    want: [],
  },
  {
    name: "a long run of white space after a config comment opener",
    files: { "src/a.js": "/* eslint" + " ".repeat(5 << 20) + "a-b-c */\n" },
    want: [],
  },
];

for (const c of hostile) {
  test(`hostile input: ${c.name} is counted and the Check completes`, async (t) => {
    const started = Date.now();

    const res = await runSuppressions(t, c.files);

    assert.equal(res.status, "completed", res.reason);
    assert.deepEqual(counts(res), new Map(c.want));
    // A quiet machine needs well under a second; the bound is generous.
    assert.ok(Date.now() - started < 30_000, "the Check took too long");
  });
}

test("a file that is not JavaScript or TypeScript keeps the line match", async (t) => {
  const got = await countsOf(t, {
    "src/deploy.sh": "# eslint-disable-line\n# shellcheck disable=SC2086\n",
    "src/Dockerfile": "# hadolint ignore=DL3008\nRUN echo '# nosemgrep'\n",
    "src/page.html": "<!-- eslint-disable -->\n<p>// @ts-ignore</p>\n",
    "src/style.css": "/* eslint-disable\n * @ts-nocheck */\n",
    "src/data.json": '"x": "// @ts-ignore"\n// c8 ignore next\n',
  });

  assert.deepEqual(
    got,
    new Map([
      ["eslint-disable in source", 3],
      ["shellcheck disable in source", 1],
      ["hadolint ignore in source", 1],
      ["nosemgrep in source", 1],
      ["@ts-ignore in source", 2],
      ["@ts-nocheck in source", 1],
      ["c8 ignore in source", 1],
    ]),
  );
});

test("a block comment spanning lines counts in each JavaScript and TypeScript extension", async (t) => {
  const files: Record<string, string> = {};
  for (const ext of ["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"]) {
    files[`src/a.${ext}`] = "/*\n eslint-disable\n*/\n";
  }

  const got = await countsOf(t, files);

  assert.deepEqual(got, new Map([["eslint-disable in source", 8]]));
});

test("every kind of the comment scanner is a kind of the Report, in the Report's order", () => {
  const order = [...directiveKinds, eslintRuleOffKind].map((k) =>
    suppressionKinds.indexOf(k),
  );

  assert.ok(!order.includes(-1), JSON.stringify(order));
  assert.equal(suppressionKinds.length, directiveKinds.length + 1);
  assert.deepEqual(suppressionKinds.slice(0, 17), directiveKinds.slice(0, 17));
});
