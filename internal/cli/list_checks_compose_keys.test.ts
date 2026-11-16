// Seam A without Docker: what list-checks says about a compose file that does
// not fit the compose format (spec 19, finding N6) and about the compose keys
// the Run does not follow (finding G11). The Report says the same in the
// Limitations compose_file_unreadable and compose_keys_not_followed; the
// stand-in test of the Report is in services.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  listChecksJSON,
  type ListJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const unreadable = "compose_file_unreadable";
const notFollowed = "compose_keys_not_followed";

/** limitsOf is the Limitations of Discovery with the reason code, over every Context. */
function limitsOf(l: ListJSON, code: string): string[] {
  return l.contexts
    .flatMap((c) => c.limitations)
    .filter((x) => x.reason_code === code)
    .map((x) => x.message);
}

test("a compose file whose services is a list shows why, with its line", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  - web\n  - db\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const messages = limitsOf(l, unreadable);
  assert.equal(messages.length, 1, JSON.stringify(messages));
  const message = messages[0] ?? "";
  assert.ok(message.includes("compose.yaml"), message);
  assert.ok(message.includes("line 2: cannot unmarshal !!seq into"), message);
  assert.ok(!message.includes('yaml:\\"'), "no Go type text: " + message);
  assert.ok(!message.endsWith("yaml: unmarshal errors:`."), message);
  assert.deepEqual(l.services, []);
});

test("the reason shows the first three messages and no more", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": [
      "services:",
      "  a: 5",
      "  b:",
      "    image: [x]",
      "  c:",
      "    image: {k: v}",
      "  d:",
      "    image: [y]",
      "",
    ].join("\n"),
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const message = limitsOf(l, unreadable)[0] ?? "";
  for (const line of ["line 2:", "line 4:", "line 6:"]) {
    assert.ok(message.includes(line), `${line} in ${message}`);
  }
  assert.ok(!message.includes("line 8:"), message);
});

test("project text in a message stays one capped code span", async (t) => {
  // A duplicated service name with Markdown, a line break and 10,000 characters.
  const key = `**bold** [link](http://evil.test)\\nsecond line ${"x".repeat(10_000)}`;
  const dir = projectWith(t, {
    "package.json": "{}",
    // Explicit keys: an implicit key may not be longer than 1,024 characters.
    "compose.yaml": `services:\n  ? "${key}"\n  : image: redis:7\n  ? "${key}"\n  : image: redis:6\n`,
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const message = limitsOf(l, unreadable)[0] ?? "";
  assert.ok(message.length < 700, `${String(message.length)} characters`);
  assert.ok(!message.includes("\n"), message);
  assert.ok(message.includes("line 4:"), message);
  assert.ok(message.includes("..."), "the text is cut: " + message);
  // The offending text is quoted as code, so its Markdown does nothing.
  assert.match(message, /`line 4: [^`]*`/);
  assert.ok(!message.includes("x".repeat(300)), message);
});

test("a base file with include and services that use extends, env_file and profiles names each key", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": [
      "include:",
      "  - other.yaml",
      "services:",
      "  db:",
      "    image: postgres:16",
      "    profiles: [test]",
      "  web:",
      "    build: .",
      "    extends:",
      "      file: base.yaml",
      "      service: web",
      "    env_file: .env.web",
      "  worker:",
      "    image: redis:7",
      "    env_file: [a.env, b.env]",
      "    profiles: [jobs]",
      "  plain:",
      "    image: redis:7",
      "",
    ].join("\n"),
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const messages = limitsOf(l, notFollowed);
  const of = (what: string): string => {
    const found = messages.filter((m) => m.includes(what));
    assert.equal(found.length, 1, `${what} in ${JSON.stringify(messages)}`);
    return found[0] ?? "";
  };
  assert.ok(of("compose.yaml").includes("include"));
  const db = of("service db uses");
  assert.ok(db.includes("profiles") && !db.includes("env_file"), db);
  const web = of("service web uses");
  assert.ok(web.includes("extends") && web.includes("env_file"), web);
  assert.ok(!web.includes("profiles"), web);
  const worker = of("service worker uses");
  assert.ok(worker.includes("env_file") && worker.includes("profiles"), worker);
  assert.equal(messages.length, 4, JSON.stringify(messages));
  assert.ok(!messages.some((m) => m.includes("plain")));
});

test("the keys are in the text of list-checks too", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml":
      "services:\n  db:\n    image: postgres:16\n    profiles: [test]\n",
  });

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(notFollowed), r.stdout);
});

test("a file that contributed nothing gives no entry", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    // The base file already defines db: this file adds nothing, so what it
    // says about db changes nothing.
    "docker-compose.ci.yml":
      "include: [x.yaml]\nservices:\n  db:\n    profiles: [ci]\n    env_file: .env\n",
    // A second base file name that lost to the base file.
    "docker-compose.yml": "services:\n  db:\n    extends: {service: other}\n",
    // Not a compose file at all.
    "composer.yaml": "services:\n  stray:\n    profiles: [x]\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.deepEqual(limitsOf(l, notFollowed), []);
});

test("a service that only an additive file adds is judged by that file", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.ci.yaml":
      "services:\n  cache:\n    image: redis:7\n    profiles: [ci]\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const messages = limitsOf(l, notFollowed);
  assert.equal(messages.length, 1, JSON.stringify(messages));
  assert.ok(messages[0]?.includes("service cache uses"), messages[0]);
});

test("a key of the override file counts for the service the base file defines", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.override.yaml": "services:\n  db:\n    env_file: .env.db\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const messages = limitsOf(l, notFollowed);
  assert.equal(messages.length, 1, JSON.stringify(messages));
  assert.ok(messages[0]?.includes("env_file"), messages[0]);
});

test("an empty key is no use of the key", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml":
      "services:\n  db:\n    image: postgres:16\n    profiles: []\n    env_file:\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.deepEqual(limitsOf(l, notFollowed), []);
});
