// The start command parser (spec checks-find-what-they-say, ticket 12,
// finding Q7), seen through what modules.cycles takes from it: the production
// entry points and the start commands that did not resolve.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { tree } from "./checks.testutil.ts";
import {
  cyclesEntryPoints,
  interpretCycles,
  maxStartCommandBytes,
  maxUnresolvedStarts,
  type CruiseResult,
  type ProductionEntries,
} from "./modules_cycles.ts";
import { packageInput } from "./quality_unused.testutil.ts";
import {
  maxStartNesting,
  maxStartProcessFiles,
  maxStartWrappers,
  parseStartCommand,
  parseStartScript,
  splitShell,
  type StartContext,
} from "./start_command.ts";

const signal = new AbortController().signal;

/** sources are the files of the made-up project that its start commands name. */
const sources = [
  "server.js",
  "migrate.js",
  "src/app.js",
  "src/worker.js",
  "tools/serve.js",
];

/** Project is what a row of the tables states: package.json scripts and an optional Dockerfile. */
interface Project {
  scripts?: Record<string, string>;
  dockerfile?: string;
  /** files are other files of the project, such as a pm2 file or a Procfile. */
  files?: Record<string, string>;
}

/**
 * entriesOf reads the entry points of a made-up package with the given start
 * script, other scripts and Dockerfile lines, among the cruised files
 * `sources`. The package has no `main` and no index.js, so every entry point
 * comes from a start command.
 */
async function entriesOf(
  t: TestContext,
  project: Project,
): Promise<ProductionEntries> {
  const proj = tree(t, {
    "package.json": JSON.stringify(
      { name: "svc", scripts: project.scripts ?? {} },
      null,
      2,
    ),
    ...(project.dockerfile === undefined
      ? {}
      : { Dockerfile: "FROM node:22-alpine\n" + project.dockerfile + "\n" }),
    ...project.files,
  });
  const c = proj.contexts.find((x) => x.package !== null);
  assert.ok(c);
  return cyclesEntryPoints(signal, packageInput(proj, c, proj.root), sources);
}

// One command per row, each given the way it is written: as the start script
// or as the CMD of a Dockerfile.
const rows: [
  name: string,
  project: Project,
  files: string[],
  unresolved: boolean,
][] = [
  [
    "a Node option with a separate value",
    { scripts: { start: "node --max-http-header-size 16384 server.js" } },
    ["server.js"],
    false,
  ],
  [
    "--env-file-if-exists",
    { scripts: { start: "node --env-file-if-exists .env server.js" } },
    ["server.js"],
    false,
  ],
  [
    "--watch-path",
    { scripts: { start: "node --watch-path ./src server.js" } },
    ["server.js"],
    false,
  ],
  [
    "options joined with = and a flag",
    {
      scripts: {
        start:
          "node --max-old-space-size=4096 --enable-source-maps -r dotenv/config src/app",
      },
    },
    ["src/app.js"],
    false,
  ],
  [
    "tini with its --",
    { dockerfile: 'CMD ["tini", "--", "node", "server.js"]' },
    ["server.js"],
    false,
  ],
  [
    "tini with an option",
    { dockerfile: 'CMD ["tini", "-g", "--", "node", "server.js"]' },
    ["server.js"],
    false,
  ],
  [
    "dumb-init",
    { dockerfile: "CMD dumb-init node server.js" },
    ["server.js"],
    false,
  ],
  [
    "sh -c",
    { scripts: { start: 'sh -c "node server.js"' } },
    ["server.js"],
    false,
  ],
  [
    "bash -lc in exec form",
    { dockerfile: 'CMD ["bash", "-lc", "node server.js"]' },
    ["server.js"],
    false,
  ],
  [
    "a shell-form CMD with exec",
    { dockerfile: "CMD exec node server.js" },
    ["server.js"],
    false,
  ],
  [
    "cross-env",
    { scripts: { start: "cross-env NODE_ENV=production node server.js" } },
    ["server.js"],
    false,
  ],
  [
    "dotenv with its --",
    { scripts: { start: "dotenv -- node server.js" } },
    ["server.js"],
    false,
  ],
  [
    "dotenv with a file",
    { scripts: { start: "dotenv -e .env -- node server.js" } },
    ["server.js"],
    false,
  ],
  [
    "nodemon",
    { scripts: { start: "nodemon server.js" } },
    ["server.js"],
    false,
  ],
  [
    "nodemon with options",
    { scripts: { start: "nodemon --watch src --ext js -- server.js" } },
    ["server.js"],
    false,
  ],
  [
    "pm2-runtime",
    { scripts: { start: "pm2-runtime server.js" } },
    ["server.js"],
    false,
  ],
  [
    "an environment assignment",
    { scripts: { start: "A=1 node server.js" } },
    ["server.js"],
    false,
  ],
  [
    "npm start in a Dockerfile follows the start script",
    {
      scripts: { start: "node server.js" },
      dockerfile: "CMD npm start",
    },
    ["server.js"],
    false,
  ],
  [
    "npm run in a Dockerfile follows the script",
    {
      scripts: { serve: "node tools/serve.js" },
      dockerfile: 'CMD ["npm", "run", "serve"]',
    },
    ["tools/serve.js"],
    false,
  ],
  [
    "a chain reads every node step",
    { scripts: { start: "node migrate.js && node server.js" } },
    ["migrate.js", "server.js"],
    false,
  ],
  [
    "a chain with npm run and a shell",
    {
      scripts: {
        start: "npm run build && sh -c 'node server.js'",
        build: "tsc",
      },
    },
    ["server.js"],
    false,
  ],
  [
    "node --run follows a script",
    { scripts: { start: "node --run serve", serve: "node tools/serve.js" } },
    ["tools/serve.js"],
    false,
  ],
  [
    "a step that reads a file from a pipe",
    { scripts: { start: "node server.js | pino-pretty" } },
    ["server.js"],
    false,
  ],
  [
    "pm2 start with a script",
    { scripts: { start: "pm2 start server.js --name api" } },
    ["server.js"],
    false,
  ],
  [
    "pm2 start with a JSON pm2 file",
    {
      scripts: { start: "pm2 start pm2.json" },
      files: { "pm2.json": '{"apps": [{"script": "./server.js"}]}' },
    },
    ["server.js"],
    false,
  ],
  [
    "pm2 with another command starts nothing",
    { scripts: { start: "pm2 logs server.js" } },
    [],
    false,
  ],
  [
    "--allow-fs-read and --allow-fs-write",
    {
      scripts: {
        start:
          "node --permission --allow-fs-read /data --allow-fs-write /tmp server.js",
      },
    },
    ["server.js"],
    false,
  ],
  [
    "--snapshot-blob",
    { scripts: { start: "node --snapshot-blob snap.blob server.js" } },
    ["server.js"],
    false,
  ],
  [
    "--experimental-config-file",
    {
      scripts: {
        start: "node --experimental-config-file node.config.json server.js",
      },
    },
    ["server.js"],
    false,
  ],
  [
    "the steps before a cd keep their files",
    { scripts: { start: "node migrate.js && cd tools && node serve.js" } },
    ["migrate.js"],
    true,
  ],
  [
    "pm2-runtime with start and options",
    { scripts: { start: "pm2-runtime start -i max --name api -- server.js" } },
    ["server.js"],
    false,
  ],
  [
    "a pm2 file written in JavaScript is not read",
    {
      scripts: { start: "pm2-runtime start ecosystem.config.js" },
      files: {
        "ecosystem.config.js":
          "module.exports = {apps: [{script: 'server.js'}]}",
      },
    },
    [],
    true,
  ],
  [
    "a JSON pm2 file gives the script of each app",
    {
      scripts: { start: "pm2-runtime start --env production pm2.json" },
      files: {
        "pm2.json":
          '{"apps": [{"script": "./server.js"}, {"script": "src/worker"}]}',
      },
    },
    ["server.js", "src/worker.js"],
    false,
  ],
  [
    "a YAML pm2 file with an app script that does not resolve",
    {
      scripts: { start: "pm2-runtime ecosystem.yml" },
      files: {
        "ecosystem.yml": "apps:\n  - script: server.js\n  - script: gone.js\n",
      },
    },
    ["server.js"],
    true,
  ],
  [
    "a pm2 app that runs npm follows the script",
    {
      scripts: {
        start: "pm2-runtime start pm2.json",
        serve: "node tools/serve.js",
      },
      files: {
        "pm2.json": '{"apps": [{"script": "npm", "args": "run serve"}]}',
      },
    },
    ["tools/serve.js"],
    false,
  ],
  [
    "a pm2 file that is missing",
    { dockerfile: 'CMD ["pm2-runtime", "start", "nothing.json"]' },
    [],
    true,
  ],
  [
    "a pm2 file outside the package",
    { dockerfile: 'CMD ["pm2-runtime", "start", "/etc/pm2.json"]' },
    [],
    true,
  ],
  [
    "a shell with options before -c",
    { scripts: { start: "bash -o pipefail -e -c 'node server.js'" } },
    ["server.js"],
    false,
  ],
  [
    "a shell that runs a file and not a string",
    { scripts: { start: "sh ./start.sh" } },
    [],
    false,
  ],
  [
    "comments, line continuations and escaped spaces",
    {
      scripts: {
        start:
          "node \\\n  server.js # the service\n# a comment\nnode migrate.js",
      },
    },
    ["server.js", "migrate.js"],
    false,
  ],
  [
    "a double-quoted file name",
    { scripts: { start: 'node "tools/serve.js" --name "a b"' } },
    ["tools/serve.js"],
    false,
  ],
  [
    "node --run with a script that is missing",
    { scripts: { start: "node --run nothing" } },
    [],
    true,
  ],
  [
    "the file after --",
    { scripts: { start: "node -- server.js" } },
    ["server.js"],
    false,
  ],
  [
    "exec with its option",
    { dockerfile: "CMD exec -a api node server.js" },
    ["server.js"],
    false,
  ],
  // Nothing is guessed: a token that names no file of the project is no entry
  // point, and the command is named.
  [
    "a file that is not in the project",
    { scripts: { start: "node ./missing.js" } },
    [],
    true,
  ],
  [
    "the file after a Node option is not a fallback for a missing file",
    { scripts: { start: "node --watch-path ./src ./missing.js" } },
    [],
    true,
  ],
  [
    "a variable instead of a file",
    { scripts: { start: "node $ENTRY" } },
    [],
    true,
  ],
  [
    "one step resolves and the other does not",
    { scripts: { start: "node migrate.js && node ./gone.js" } },
    ["migrate.js"],
    true,
  ],
  [
    "npm start without a start script runs server.js, which is there",
    { dockerfile: "CMD npm start" },
    ["server.js"],
    false,
  ],
  [
    "an npm script that starts no file",
    { scripts: { serve: "nest start" }, dockerfile: "CMD npm run serve" },
    [],
    true,
  ],
  ["a script that is missing", { dockerfile: "CMD npm run nothing" }, [], true],
  [
    "a working directory the parser does not follow",
    { scripts: { start: "cd tools && node serve.js" } },
    [],
    true,
  ],
  [
    "a program that is not Node is no start command",
    { dockerfile: 'CMD ["nginx", "-g", "daemon off;"]' },
    [],
    false,
  ],
  [
    "inline code starts no file",
    { scripts: { start: 'node -e "console.log(1)"' } },
    [],
    false,
  ],
];

void test("start commands, one per row, give the files they start", async (t) => {
  for (const [name, project, files, unresolved] of rows) {
    await t.test(name, async (t) => {
      const got = await entriesOf(t, project);
      assert.deepEqual(got.files, files);
      assert.equal(got.unresolved.length > 0, unresolved, name);
    });
  }
});

void test("an unresolved command names its file and line", async (t) => {
  const got = await entriesOf(t, {
    scripts: { build: "tsc", start: "node ./missing.js" },
    dockerfile: 'COPY . .\n\n# the service\nCMD ["node", "./gone.js"]',
  });

  assert.deepEqual(got.unresolved, [
    { source: "package.json", line: 5, command: "node ./missing.js" },
    { source: "Dockerfile", line: 5, command: "node ./gone.js" },
  ]);
});

// The Limitation, through interpretCycles.

function noViolations(): CruiseResult {
  return {
    version: "18.7.0",
    total_cruised: 1,
    violations: [],
    unresolved: [],
    edges: new Map(),
    unparsed: [],
    unparsed_total: 0,
    error: "",
    unreadable: "",
    raw: "",
  };
}

function limitationOf(
  t: TestContext,
  entries: ProductionEntries,
): string | undefined {
  const proj = tree(t, { "package.json": `{"name": "svc"}` });
  const c = proj.contexts.find((x) => x.package !== null);
  assert.ok(c);
  const res = interpretCycles(
    packageInput(proj, c, proj.root),
    noViolations(),
    [],
    entries,
  );
  return res.limitations?.find(
    (l) => l.reason_code === "production_entry_points_unknown",
  )?.message;
}

void test("the Limitation lists at most 10 commands and says how many more", (t) => {
  const unresolved = Array.from({ length: 13 }, (_, i) => ({
    source: "Dockerfile",
    line: i + 1,
    command: `node ./gone${String(i)}.js`,
  }));

  const message = limitationOf(t, {
    files: ["server.js"],
    started: new Map(),
    unresolved,
  });

  assert.ok(message);
  assert.equal(message.split("` (Dockerfile:").length - 1, maxUnresolvedStarts);
  assert.ok(message.includes("`node ./gone0.js` (Dockerfile:1)"));
  assert.ok(message.includes("`node ./gone9.js` (Dockerfile:10)"));
  assert.ok(!message.includes("gone10"));
  assert.ok(message.endsWith(", and 3 more."), message);
});

void test("a command with Markdown and a line break is one code span, cut at 200 bytes", (t) => {
  const hostile =
    "node ./gone.js ](https://example.invalid/x) `**bold**`\n# Heading\n" +
    "x".repeat(400);

  const message = limitationOf(t, {
    files: ["server.js"],
    started: new Map(),
    unresolved: [{ source: "package.json", line: 7, command: hostile }],
  });

  assert.ok(message);
  assert.ok(!message.includes("\n"), "one line");
  const span = /: (``.*``) \(package\.json:7\)\.$/.exec(message)?.[1];
  assert.ok(span, message);
  assert.ok(
    Buffer.byteLength(span) <= maxStartCommandBytes,
    `${String(Buffer.byteLength(span))} bytes`,
  );
  assert.ok(span.includes("..."), "the cut is marked");
});

void test("without any entry point the Limitation says so and still lists the commands", (t) => {
  const message = limitationOf(t, {
    files: [],
    started: new Map(),
    unresolved: [{ source: "Dockerfile", line: 2, command: "node ./gone.js" }],
  });

  assert.ok(message);
  assert.ok(message.startsWith("No production entry point of this package"));
  assert.ok(message.endsWith("`node ./gone.js` (Dockerfile:2)."), message);
});

void test("a project without unresolved commands and with entry points has no Limitation", (t) => {
  assert.equal(
    limitationOf(t, {
      files: ["server.js"],
      started: new Map(),
      unresolved: [],
    }),
    undefined,
  );
});

// Hostile input: the parser ends and works in time linear in the size of the
// command. The wall-clock limits are generous multiples of the measured time.

const ctx: StartContext = {
  scripts: new Map(),
  resolve: (token) => (token === "server.js" ? "server.js" : ""),
};

void test("a command of 10,000 tokens and of 200,000 tokens is read", () => {
  for (const n of [10_000, 200_000]) {
    const started = Date.now();
    const words = ["node", ...Array.from({ length: n }, () => "--flag")];
    const got = parseStartCommand([...words, "server.js"], ctx);
    assert.deepEqual(got.files, ["server.js"]);
    const text = "node " + "--flag ".repeat(n) + "server.js";
    assert.deepEqual(parseStartScript(text, ctx).files, ["server.js"]);
    assert.ok(Date.now() - started < 10_000, `${String(n)} tokens`);
  }
});

void test("a chain of 100,000 steps is cut and the command counts as not resolved", () => {
  const text = "node server.js && ".repeat(100_000) + "node server.js";
  const got = parseStartScript(text, ctx);
  assert.equal(got.unresolved, true);
  assert.deepEqual(got.files, ["server.js"]);
});

// A wrapper may stand in front of a wrapper: the parser walks the words with
// an index, takes at most maxStartWrappers layers and counts the command as
// not resolved after that. Re-slicing the words per layer would be quadratic.
void test("100,000 wrapper words in front of node end fast, with the command not resolved", () => {
  for (const wrapper of ["exec", "cross-env A=1", "tini --", "dotenv --"]) {
    const text = `${wrapper} `.repeat(100_000) + "node server.js";
    const started = Date.now();
    const script = parseStartScript(text, ctx);
    const exec = parseStartCommand(text.split(" "), ctx);
    assert.ok(
      Date.now() - started < 3000,
      `${wrapper}: ${String(Date.now() - started)} ms`,
    );
    for (const got of [script, exec]) {
      assert.equal(got.unresolved, true, wrapper);
      assert.deepEqual(got.files, [], wrapper);
    }
  }
});

void test("as many wrapper layers as the limit are read, one more is not", () => {
  const within = "exec ".repeat(maxStartWrappers) + "node server.js";
  assert.deepEqual(parseStartScript(within, ctx).files, ["server.js"]);
  const over = "exec ".repeat(maxStartWrappers + 1) + "node server.js";
  assert.deepEqual(parseStartScript(over, ctx), {
    files: [],
    unresolved: true,
  });
});

void test("sh -c a thousand times, nested and flat, ends", () => {
  const flat = parseStartScript("sh -c ".repeat(1000) + "node server.js", ctx);
  assert.equal(typeof flat.unresolved, "boolean");

  // Real nesting needs the quotes of every level escaped, so its text doubles
  // per level: a text of this depth is as deep as one can be written.
  let text = "node server.js";
  const depth = maxStartNesting + 4;
  for (let i = 0; i < depth; i++) {
    text = `sh -c "${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  const nested = parseStartScript(text, ctx);
  assert.equal(nested.unresolved, true, "nested deeper than the parser reads");
  assert.deepEqual(nested.files, []);

  let shallow = "node server.js";
  for (let i = 0; i < maxStartNesting; i++) {
    shallow = `sh -c "${shallow.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  assert.deepEqual(parseStartScript(shallow, ctx).files, ["server.js"]);
});

/** viaRun builds scripts s0 .. s<levels>: each opens one `sh -c` and runs the next one with `node --run`, the last one runs node server.js. */
function viaRun(levels: number): Map<string, string> {
  const scripts = new Map<string, string>();
  for (let i = 0; i < levels; i++) {
    scripts.set(`s${String(i)}`, `sh -c "node --run s${String(i + 1)}"`);
  }
  scripts.set(`s${String(levels)}`, "node server.js");
  return scripts;
}

void test("node --run keeps the nesting of the shells around it, so the cap holds", () => {
  const within = parseStartCommand(["node", "--run", "s0"], {
    scripts: viaRun(maxStartNesting),
    resolve: ctx.resolve,
  });
  assert.deepEqual(within, { files: ["server.js"], unresolved: false });
  const over = parseStartCommand(["node", "--run", "s0"], {
    scripts: viaRun(maxStartNesting + 1),
    resolve: ctx.resolve,
  });
  assert.deepEqual(over, { files: [], unresolved: true });
});

void test("an unterminated quote starts nothing and is not resolved", () => {
  for (const text of [
    'node "server.js',
    "node 'server.js",
    'sh -c "node \'server.js"',
    'node server.js && node "',
  ]) {
    const got = parseStartScript(text, ctx);
    assert.equal(got.unresolved, true, text);
  }
  assert.equal(splitShell("a 'b").broken, true);
  assert.equal(splitShell('a "b\\').broken, true);
});

void test("scripts that call each other in a ring end", () => {
  const scripts = new Map([
    ["a", "npm run b && npm run c"],
    ["b", "npm run a"],
    ["c", "npm run a && npm run b && npm start"],
    ["start", "npm run a"],
  ]);
  const got = parseStartCommand(["npm", "start"], {
    scripts,
    resolve: ctx.resolve,
  });
  assert.deepEqual(got.files, []);
  assert.equal(got.unresolved, true);
});

/** chained builds scripts s0 .. s<levels>, each running the next one 50 times, the last one node server.js. */
function chained(levels: number): Map<string, string> {
  const scripts = new Map<string, string>();
  for (let i = 0; i < levels; i++) {
    scripts.set(
      `s${String(i)}`,
      `npm run s${String(i + 1)} && `.repeat(50) + "true",
    );
  }
  scripts.set(`s${String(levels)}`, "node server.js");
  return scripts;
}

void test("scripts that each call the next one many times are followed once each", () => {
  // Followed per call, 50 calls on each of 20 levels would be 50^20 steps.
  const started = Date.now();
  const got = parseStartCommand(["npm", "run", "s0"], {
    scripts: chained(20),
    resolve: ctx.resolve,
  });
  assert.deepEqual(got.files, ["server.js"]);
  assert.equal(got.unresolved, false);
  assert.ok(Date.now() - started < 10_000);
});

void test("a command that needs more than the step limit is cut and counts as not resolved", () => {
  const got = parseStartCommand(["npm", "run", "s0"], {
    scripts: chained(200),
    resolve: ctx.resolve,
  });
  assert.equal(got.unresolved, true);
});

/** pm2App is the app of a pm2 file in JSON that runs the given command through pm2-runtime. */
const pm2Runs = (file: string): string =>
  `{"script":"pm2-runtime","args":["start","${file}"]}`;

void test("a pm2 file that names itself, and two that name each other, are expanded once", async (t) => {
  const self = await entriesOf(t, {
    scripts: { start: "pm2-runtime start a.json" },
    files: {
      "a.json": `{"apps": [${pm2Runs("./a.json")}, {"script": "server.js"}]}`,
    },
  });
  const ring = await entriesOf(t, {
    scripts: { start: "pm2-runtime start a.json" },
    files: {
      "a.json": `{"apps": [${pm2Runs("b.json")}, {"script": "server.js"}]}`,
      "b.json": `{"apps": [${pm2Runs("a.json")}, {"script": "migrate.js"}]}`,
    },
  });

  assert.deepEqual([self.files, self.unresolved], [["server.js"], []]);
  assert.deepEqual(
    [ring.files, ring.unresolved],
    [["server.js", "migrate.js"], []],
  );
});

void test("a pm2 file of 15,000 apps that each name the file is read once", async (t) => {
  const apps = Array.from({ length: 15_000 }, () => pm2Runs("a.json")).join(
    ",",
  );
  const started = Date.now();

  const got = await entriesOf(t, {
    scripts: { start: "pm2-runtime start a.json" },
    files: { "a.json": `{"apps": [${apps}, {"script": "server.js"}]}` },
  });

  // Without the cap the file is read and decoded about 2,000 times, which
  // takes minutes; read once it takes well under a second.
  assert.ok(Date.now() - started < 20_000, "the file is read once");
  assert.equal(
    got.unresolved.length > 0,
    true,
    "the 2,000 steps are not enough for 15,000 apps",
  );
});

void test("one start command expands at most maxStartProcessFiles different pm2 files and then counts as not resolved", async (t) => {
  const names = Array.from(
    { length: maxStartProcessFiles + 1 },
    (_, i) => `p${String(i)}.json`,
  );
  const files: Record<string, string> = {
    "fan.json": `{"apps": [${names.map(pm2Runs).join(",")}]}`,
  };
  for (const n of names) {
    files[n] = '{"apps": [{"script": "server.js"}]}';
  }

  const got = await entriesOf(t, {
    scripts: { start: "pm2-runtime start fan.json" },
    files,
  });

  assert.deepEqual(got.files, ["server.js"]);
  assert.equal(got.unresolved.length, 1, "the file over the limit is named");
});

void test("a hostile command keeps the rules of the parser: no spread of its words", () => {
  // 150,000 words stay far above the 120,000 elements at which a spread into a call overflows the stack.
  const words = Array.from({ length: 150_000 }, () => "x");
  const got = parseStartCommand(["node", "server.js", ...words], ctx);
  assert.deepEqual(got.files, ["server.js"]);
});
