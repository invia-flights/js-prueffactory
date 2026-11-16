// Compose Services: the project's compose files tell which test Services a
// Run starts. Discovery only reads the files, never runs anything.
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { project, tempFolder, writeFiles } from "./discovery.testutil.ts";
import { discover } from "./discovery.ts";
import type { ComposeService, Project } from "./discovery.ts";

function serviceOf(p: Project, name: string): ComposeService {
  const s = p.services.find((x) => x.name === name);
  assert.ok(s, `compose service ${name} not discovered`);
  return s;
}

test("a known image in the compose file is a test Service", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml":
      "services:\n  redis:\n    image: valkey/valkey:8.1-alpine\n",
  });
  const s = serviceOf(p, "redis");
  assert.equal(s.family, "valkey");
  assert.equal(s.notStarted, null);
  assert.equal(s.declared, "valkey/valkey:8.1-alpine");
  assert.equal(s.file, "docker-compose.yml");
});

test("every known family is recognised by its official image name", () => {
  const cases: Record<string, string> = {
    valkey: "valkey/valkey:8.1-alpine",
    redis: "redis:7.2",
    postgres: "docker.io/library/postgres:16",
    mysql: "mysql:8.4",
    mariadb: "mariadb:11.4",
    mongodb: "mongo:7",
    rabbitmq: "rabbitmq:3.13-management",
  };
  for (const [family, image] of Object.entries(cases)) {
    const p = project({
      "compose.yaml": `services:\n  svc:\n    image: ${image}\n`,
    });
    const s = serviceOf(p, "svc");
    assert.equal(s.family, family, image);
    assert.equal(s.notStarted, null, image);
  }
});

test("services that are never started say why", () => {
  const p = project({
    "docker-compose.yml": `services:
  app:
    build: .
    image: valkey/valkey:8
  nodejs:
    image: registry.example.invalid/team/my-service:\${IMAGE_VERSION:-latest}
  cache:
    image: ghcr.io/someone/redis:7
  proxy:
    image: nginx:1.27
  noimage:
    command: [npm, help]
`,
  });
  const want: Record<string, string> = {
    app: "build_section",
    nodejs: "private_registry",
    cache: "private_registry",
    proxy: "unknown_image",
    noimage: "no_image",
  };
  for (const [name, code] of Object.entries(want)) {
    const s = serviceOf(p, name);
    assert.equal(s.family, "", name);
    assert.equal(s.notStarted?.code, code, name);
  }
  assert.equal(
    serviceOf(p, "nodejs").declared,
    "registry.example.invalid/team/my-service:latest",
    "the image interpolated with its default",
  );
});

test("the base file and its override file are merged, other root files only add Services", () => {
  const p = project({
    "docker-compose.yml": `services:
  redis:
    image: valkey/valkey:8.1-alpine
    environment:
      A: base
      B: base
`,
    // The override file of the base file: it wins over the base file.
    "docker-compose.override.yml": `services:
  redis:
    ports: ["6379:6379"]
    environment:
      B: override
`,
    "sub/compose.yml": "services:\n  hidden:\n    image: redis:7\n",
    "docker-compose.txt": "services:\n  text:\n    image: redis:7\n",
    "my-compose.yml": "services:\n  mine:\n    image: redis:7\n",
    "compose.extra.yaml": "services:\n  extra:\n    image: postgres:16\n",
    "docker-compose.dev.yml": "services:\n  dev:\n    image: mongo:7\n",
  });
  const s = serviceOf(p, "redis");
  assert.equal(s.family, "valkey");
  assert.ok(s.env);
  assert.equal(s.env.get("A"), "base");
  assert.equal(s.env.get("B"), "override");
  const names = new Set(p.services.map((x) => x.name));
  for (const n of ["redis", "extra", "dev"]) assert.ok(names.has(n), n);
  for (const n of ["hidden", "text", "mine"]) assert.ok(!names.has(n), n);
  assert.equal(s.decidedBy, "docker-compose.yml");
  assert.deepEqual(s.alsoDefinedIn, ["docker-compose.override.yml"]);
  assert.deepEqual(p.composeFilesNotUsed, []);
});

// Spec 19, finding G7. The Go build layered every file in name order, base
// files first; the oracle case "compose problems" (dropped in the same commit)
// recorded the order of its problems. These tests state the new answers.
test("the base file is the first that exists of the four names", () => {
  const names = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
  ];
  for (let i = 0; i < names.length; i++) {
    const files: Record<string, string> = {};
    for (const n of names.slice(i)) {
      files[n] = `services:\n  db:\n    image: postgres:${String(n.length)}\n`;
    }
    const s = serviceOf(project(files), "db");
    assert.equal(s.decidedBy, names[i], `from ${String(names[i])} on`);
    assert.equal(s.declared, `postgres:${String(names[i]?.length)}`);
    assert.deepEqual(s.alsoDefinedIn, names.slice(i + 1).sort());
  }
});

test("a stale base file name decides nothing and is not used", () => {
  const p = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker-compose.yml":
      "services:\n  db:\n    image: postgres:13\n  stale:\n    image: redis:7\n",
  });
  assert.deepEqual(
    p.services.map((s) => [s.name, s.decidedBy, s.declared]),
    [["db", "compose.yaml", "postgres:16"]],
  );
  assert.deepEqual(p.composeFilesNotUsed, [
    {
      path: "docker-compose.yml",
      message:
        "The compose file docker-compose.yml is not used: the Run reads compose.yaml as the base file, and a second base file is not read for Services.",
    },
  ]);
});

test("the override file has the name of the base file with .override before the extension", () => {
  // The other extension counts when there is none with the base file's own.
  const other = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.override.yml": "services:\n  db:\n    image: redis:7\n",
  });
  assert.equal(serviceOf(other, "db").family, "redis");
  assert.equal(serviceOf(other, "db").decidedBy, "compose.override.yml");

  // The same extension wins; the other file is one that only adds.
  const both = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.override.yaml": "services:\n  db:\n    image: redis:7\n",
    "compose.override.yml": "services:\n  db:\n    image: mongo:7\n",
  });
  assert.equal(serviceOf(both, "db").declared, "redis:7");
  assert.equal(both.composeFilesNotUsed.length, 1);
  assert.equal(both.composeFilesNotUsed[0]?.path, "compose.override.yml");

  // The override file of another base name is no override of this base file.
  const foreign = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker-compose.override.yml": "services:\n  db:\n    image: redis:7\n",
  });
  assert.equal(serviceOf(foreign, "db").declared, "postgres:16");
  assert.equal(
    foreign.composeFilesNotUsed[0]?.path,
    "docker-compose.override.yml",
  );
});

test("without a base file, the other compose files add their Services", () => {
  const p = project({
    "compose.override.yaml": "services:\n  a:\n    image: redis:7\n",
    "compose.test.yml": "services:\n  b:\n    image: postgres:16\n",
  });
  assert.deepEqual(
    p.services.map((s) => [s.name, s.decidedBy]),
    [
      ["a", "compose.override.yaml"],
      ["b", "compose.test.yml"],
    ],
  );
  assert.deepEqual(p.composeFilesNotUsed, []);
});

test("of two files that only add, the first in name order defines a Service", () => {
  const p = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.b.yml": "services:\n  cache:\n    image: redis:6\n",
    "compose.a.yml": "services:\n  cache:\n    image: redis:7\n",
  });
  const cache = serviceOf(p, "cache");
  assert.equal(cache.declared, "redis:7");
  assert.equal(cache.decidedBy, "compose.a.yml");
  assert.equal(cache.definedIn, "compose.a.yml");
  assert.deepEqual(cache.alsoDefinedIn, ["compose.b.yml"]);
  assert.deepEqual(
    p.composeFilesNotUsed.map((n) => n.path),
    ["compose.b.yml"],
  );
});

test("a file that only starts with compose is no compose file: no Service, no problem, no unused file", () => {
  const p = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "composer.yaml": "services:\n  leak:\n    image: redis:7\n",
    "compose-notes.yml": "services: [this is: not valid",
    "composeX.yml":
      "services:\n  x:\n    image: redis:7\n    environment:\n      TOKEN: sk_prod_loose\n",
    "compose..yml": "services:\n  y:\n    image: redis:7\n",
  });
  assert.deepEqual(
    p.services.map((s) => s.name),
    ["db"],
  );
  assert.deepEqual(p.composeProblems, []);
  assert.deepEqual(p.composeFilesNotUsed, []);
  // Their environment sections are still registered for Redaction.
  assert.equal(
    p.serviceEnvironments.find((e) => e.service === "x")?.env.get("TOKEN"),
    "sk_prod_loose",
  );
  assert.equal(
    p.serviceEnvironments.find((e) => e.service === "leak")?.env.size,
    0,
  );
});

test("every value of one variable of one service is registered, whichever file sets it", () => {
  const set = (v: string): string =>
    `services:\n  web:\n    image: redis:7\n    environment:\n      API_TOKEN: ${v}\n`;
  const p = project({
    "compose.yml": set("sk_prod_real"),
    "compose.override.yml": set("sk_prod_override"),
    "compose.ci.yml": set("sk_prod_added"),
    "compose-notes.yml": set("sk_prod_decoy"),
  });
  assert.deepEqual(
    p.serviceEnvironments
      .filter((e) => e.service === "web")
      .map((e) => e.env.get("API_TOKEN"))
      .sort(),
    ["sk_prod_added", "sk_prod_decoy", "sk_prod_override", "sk_prod_real"],
  );
  // The base pair decides: the override file's value wins.
  assert.equal(serviceOf(p, "web").env?.get("API_TOKEN"), "sk_prod_override");
});

test("an override file that names no service is not used; an unreadable file is a problem, not an unused file", () => {
  const p = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.override.yaml": "x-note: nothing\n",
    "compose.broken.yml": "services: [this is: not valid",
  });
  assert.deepEqual(
    p.composeFilesNotUsed.map((n) => [n.path, n.message]),
    [
      [
        "compose.override.yaml",
        "The compose file compose.override.yaml is not used: as the override file of the base file it names no service.",
      ],
    ],
  );
  assert.deepEqual(
    p.composeProblems.map((x) => x.path),
    ["compose.broken.yml"],
  );
});

test("unreadable compose files are noted in the order they are read: base file, override file, the files that add, the base file names that lost", () => {
  const p = project({
    "compose.ctl.yml": 'services:\n  x:\n    image: "a\u0001"\n',
    "compose.dev.yml": "services:\n  web: nginx\n",
    "compose.override.yml":
      "services:\n  redis:\n    image: redis:7\n    environment: [A=1, 5, B]\n",
    "compose.tab.yml": "services:\n\tweb:\n",
    "compose.yml": "services: [this is: not valid",
    "docker-compose.yml":
      "services:\n  a:\n    image: redis\n  a:\n    image: valkey\n",
  });
  assert.deepEqual(p.composeProblems, [
    {
      path: "compose.yml",
      reason:
        "it is not valid YAML of the compose format: yaml: line 1: did not find expected ',' or ']'",
      messages: [],
      more: 0,
    },
    {
      path: "compose.ctl.yml",
      reason:
        "it is not valid YAML of the compose format: yaml: control characters are not allowed",
      messages: [],
      more: 0,
    },
    {
      // Spec 19, N6: a mismatch with the compose format shows its messages
      // with their lines, where the Go build's reason ended at the header.
      path: "compose.dev.yml",
      reason:
        "it is not valid YAML of the compose format: line 2: cannot unmarshal !!str `nginx` into a service",
      messages: ["line 2: cannot unmarshal !!str `nginx` into a service"],
      more: 0,
    },
    {
      path: "compose.tab.yml",
      reason:
        "it is not valid YAML of the compose format: yaml: line 2: found character that cannot start any token",
      messages: [],
      more: 0,
    },
    {
      path: "docker-compose.yml",
      reason:
        'it is not valid YAML of the compose format: line 4: mapping key "a" already defined at line 2',
      messages: ['line 4: mapping key "a" already defined at line 2'],
      more: 0,
    },
  ]);
  const redis = serviceOf(p, "redis");
  assert.equal(redis.decidedBy, "compose.override.yml");
  assert.equal(redis.declared, "redis:7");
  assert.deepEqual([...(redis.env ?? [])], [["A", "1"]]);
});

test("the environment of a file that decides nothing is still redacted", () => {
  const p = project({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker-compose.yml":
      "services:\n  db:\n    environment:\n      DB_PASSWORD: sk_prod_stalepassword\n  gone:\n    image: redis:7\n    environment:\n      TOKEN: sk_prod_other\n",
    "compose.ci.yml":
      "services:\n  db:\n    environment:\n      CI_PASSWORD: sk_prod_ci\n",
  });
  const value = (service: string, name: string): (string | undefined)[] =>
    p.serviceEnvironments
      .filter((e) => e.service === service)
      .map((e) => e.env.get(name))
      .filter((v) => v !== undefined);
  assert.deepEqual(value("db", "DB_PASSWORD"), ["sk_prod_stalepassword"]);
  assert.deepEqual(value("db", "CI_PASSWORD"), ["sk_prod_ci"]);
  assert.deepEqual(value("gone", "TOKEN"), ["sk_prod_other"]);
  // What decides stays what the base pair says.
  assert.equal(serviceOf(p, "db").env?.size, 0);
});

test("the environment is interpolated from the .env file the way compose does it", () => {
  const p = project({
    ".env": `# comment
export PASS=s3cret
USER_NAME="app user"
SINGLE='$not_expanded'
BASE=db
COMBINED=\${BASE}-1
EMPTY=
`,
    "compose.yaml": `services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: \${PASS}
      POSTGRES_USER: $USER_NAME
      POSTGRES_DB: \${MISSING:-fallback}
      A: \${EMPTY-unused}
      B: \${EMPTY:-used}
      C: \${PASS:+set}
      D: \${UNSET_VAR+nope}
      E: $\${ESCAPED}
      F: \${SINGLE}
      G: \${COMBINED}
`,
    "compose.other.yaml": `services:
  other:
    image: mysql:8.4
    environment:
      - MYSQL_ROOT_PASSWORD=\${PASS}
      - PLAIN=value=with=equals
      - FROM_ENV_FILE
`,
  });
  const db = serviceOf(p, "db");
  const want: Record<string, string> = {
    POSTGRES_PASSWORD: "s3cret",
    POSTGRES_USER: "app user",
    POSTGRES_DB: "fallback",
    A: "",
    B: "used",
    C: "set",
    D: "",
    E: "${ESCAPED}",
    F: "$not_expanded",
    G: "db-1",
  };
  for (const [k, v] of Object.entries(want)) {
    assert.equal(db.env?.get(k), v, k);
  }
  assert.deepEqual(db.unresolved, []);
  const other = serviceOf(p, "other");
  assert.ok(other.env);
  assert.equal(other.env.get("MYSQL_ROOT_PASSWORD"), "s3cret");
  assert.equal(other.env.get("PLAIN"), "value=with=equals");
  assert.ok(
    !other.env.has("FROM_ENV_FILE"),
    "a bare name without a value in .env must not be passed",
  );
});

test("a variable that cannot be resolved blocks the service", () => {
  const p = project({
    "docker-compose.yml": `services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
      OTHER: \${REQUIRED:?must be set}
      FINE: \${DEFAULTED:-x}
`,
  });
  assert.deepEqual(serviceOf(p, "db").unresolved, ["DB_PASSWORD", "REQUIRED"]);
});

test("the host environment never feeds the interpolation", (t) => {
  process.env.JSPF_HOST_SECRET = "from-the-host";
  t.after(() => {
    delete process.env.JSPF_HOST_SECRET;
  });
  const p = project({
    "docker-compose.yml":
      "services:\n  db:\n    image: postgres:16\n    environment:\n      X: ${JSPF_HOST_SECRET}\n",
  });
  const db = serviceOf(p, "db");
  assert.notEqual(db.env?.get("X"), "from-the-host");
  assert.equal(db.unresolved.length, 1);
});

test("a different version than the pinned one is noted", () => {
  const cases: [string, boolean][] = [
    ["valkey/valkey:8.1-alpine", false], // the pinned version
    ["valkey/valkey:8.1.3", false], // a patch release of it: same series
    ["valkey/valkey:8", false],
    ["valkey/valkey", false], // no version asked for
    ["valkey/valkey:latest", false],
    ["valkey/valkey:7.2-alpine", true],
    ["postgres:12", true],
    ["postgres:17-alpine", false],
  ];
  for (const [image, differ] of cases) {
    const p = project({
      "compose.yml": `services:\n  s:\n    image: ${image}\n`,
    });
    assert.equal(serviceOf(p, "s").versionDiffers, differ, image);
  }
});

test("service names that could inject options are never started", () => {
  const p = project({
    "compose.yml":
      'services:\n  "--privileged":\n    image: redis:7\n  "a b":\n    image: redis:7\n  ok_name-1.x:\n    image: redis:7\n',
  });
  for (const name of ["--privileged", "a b"]) {
    assert.equal(serviceOf(p, name).notStarted?.code, "invalid_service_name");
  }
  assert.equal(serviceOf(p, "ok_name-1.x").notStarted, null);
});

test("an unreadable compose file is noted with yaml.v3's first error line", () => {
  const p = project({
    "compose.yml": "services: [this is: not valid",
    "compose.override.yml": "services:\n  redis:\n    image: redis:7\n",
  });
  assert.deepEqual(p.composeProblems, [
    {
      path: "compose.yml",
      reason:
        "it is not valid YAML of the compose format: yaml: line 1: did not find expected ',' or ']'",
      messages: [],
      more: 0,
    },
  ]);
  assert.equal(
    serviceOf(p, "redis").family,
    "redis",
    "the readable file must still count",
  );
});

test("a compose file whose aliases expand without end is noted as invalid, quickly", () => {
  let doc = "x-a0: &x-a0 [x, x, x, x, x, x, x, x, x]\n";
  for (let i = 1; i <= 6; i++) {
    const refs = Array<string>(9)
      .fill(`*x-a${String(i - 1)}`)
      .join(", ");
    doc += `x-a${String(i)}: &x-a${String(i)} [${refs}]\n`;
  }
  doc += "services:\n  web:\n    image: redis:7\n    command: *x-a6\n";
  const start = Date.now();
  const p = project({
    "compose.yml": doc,
    "compose.override.yml": "services:\n  cache:\n    image: redis:7\n",
  });
  assert.ok(Date.now() - start < 2000, `took ${String(Date.now() - start)} ms`);
  assert.deepEqual(p.composeProblems, [
    {
      path: "compose.yml",
      reason:
        "it is not valid YAML of the compose format: yaml: document contains excessive aliasing",
      messages: [],
      more: 0,
    },
  ]);
  assert.equal(serviceOf(p, "cache").family, "redis");
  assert.equal(p.services.length, 1);
});

test("environment values that are not strings read as Go formats them", () => {
  const p = project({
    "compose.yml": `services:
  db:
    image: postgres:16
    environment:
      INT: 0x1F
      FLOAT: 1e3
      BIG: 18446744073709551616
      SMALL: 1e-7
      BOOL: true
      DATE: 2001-12-14
      OCTAL: 017
      LIST: [a, 1]
      MAP: {b: 2, a: 1}
      INF: .inf
`,
  });
  assert.deepEqual(Object.fromEntries(serviceOf(p, "db").env ?? []), {
    INT: "31",
    FLOAT: "1000",
    BIG: "18446744073709552000",
    SMALL: "0.0000001",
    BOOL: "true",
    DATE: "2001-12-14 00:00:00 +0000 UTC",
    OCTAL: "15",
    LIST: "[a 1]",
    MAP: "map[a:1 b:2]",
    INF: "+Inf",
  });
});

test("a map key nested 4,000 levels is named by its start, at most 200 bytes, ending in ...", () => {
  const key = "[".repeat(4000) + "]".repeat(4000);
  const p = project({
    "compose.yml": `services:\n  db:\n    image: postgres:16\n    environment:\n      ? ${key}\n      : x\n`,
  });

  assert.equal(p.composeProblems.length, 1);
  const reason = p.composeProblems[0]?.reason ?? "";
  const prefix =
    "it is not valid YAML of the compose format: yaml: invalid map key: ";
  assert.ok(reason.startsWith(prefix), reason);
  const shown = reason.slice(prefix.length);
  assert.ok(shown.startsWith("[]interface {}{[]interface {}{"), shown);
  assert.ok(shown.endsWith("..."), shown);
  assert.ok(Buffer.byteLength(shown) <= 200 + 3, shown);
});

test("an invalid map key that is short still prints as Go prints it", () => {
  const p = project({
    "compose.yml":
      "services:\n  db:\n    image: postgres:16\n    environment:\n      ? [a, 1]\n      : x\n",
  });

  assert.equal(
    p.composeProblems[0]?.reason,
    'it is not valid YAML of the compose format: yaml: invalid map key: []interface {}{"a", 1}',
  );
});

test("an environment value nested 4,000 levels reads as its start, at most 200 bytes, ending in ...", () => {
  const value = "[".repeat(4000) + "]".repeat(4000);
  const p = project({
    "compose.yml": `services:\n  db:\n    image: postgres:16\n    environment:\n      A: ${value}\n`,
  });

  const a = serviceOf(p, "db").env?.get("A") ?? "";
  assert.ok(a.startsWith("[[[["), a);
  assert.ok(a.endsWith("..."), a);
  assert.ok(Buffer.byteLength(a) <= 200 + 3, a);
});

test("an environment value is cut where its 21st level of nesting begins", () => {
  const at = (levels: number): string => {
    const value = "[".repeat(levels) + "x" + "]".repeat(levels);
    const p = project({
      "compose.yml": `services:\n  db:\n    image: postgres:16\n    environment:\n      A: ${value}\n`,
    });
    return serviceOf(p, "db").env?.get("A") ?? "";
  };

  assert.equal(at(3), "[[[x]]]");
  assert.equal(at(20), "[".repeat(20) + "x" + "]".repeat(20));
  assert.equal(at(21), "[".repeat(20) + "...");
});

test("an environment value longer than 200 bytes is cut at 200 bytes and ends in ...", () => {
  const items = Array.from({ length: 100 }, (_, i) => `item${String(i)}`);
  const p = project({
    "compose.yml": `services:\n  db:\n    image: postgres:16\n    environment:\n      A: [${items.join(", ")}]\n`,
  });

  const a = serviceOf(p, "db").env?.get("A") ?? "";
  assert.equal(a, `[${items.join(" ")}]`.slice(0, 200) + "...");
});

test("an environment entry nested 33 levels reports a variable the tool could not resolve", () => {
  const word = (levels: number): string =>
    "${A:-".repeat(levels) + "${B}" + "}".repeat(levels);
  const at = (levels: number) =>
    serviceOf(
      project({
        "compose.yml": `services:\n  db:\n    image: postgres:16\n    environment:\n      X: "${word(levels)}"\n`,
      }),
      "db",
    );

  // 31 defaults and the ${B} are 32 levels
  assert.deepEqual(at(31).unresolved, ["B"]);
  assert.deepEqual(at(32).unresolved, ["a value nested deeper than 32 levels"]);
  assert.deepEqual(at(20_000).unresolved, [
    "a value nested deeper than 32 levels",
  ]);
});

test("the file of a key that is not followed is the first of the base file, its override file and the additive files that uses one, not the smallest name", () => {
  // The override file sorts before the base file by name, and the additive
  // file sorts before both; the base file comes first in the order of the Run.
  const p = project({
    "docker-compose.yml":
      "services:\n  db:\n    image: postgres:16\n    profiles: [dev]\n",
    "docker-compose.override.yml": "services:\n  db:\n    env_file: .env.db\n",
  });
  assert.deepEqual(p.composeKeysNotFollowed, [
    {
      path: "docker-compose.yml",
      service: "db",
      keys: ["env_file", "profiles"],
    },
  ]);
});

test("a compose file that cannot be read is noted without the path of the host", (t) => {
  if (process.getuid?.() === 0) {
    t.skip("a user that may read every file");
    return;
  }
  const root = tempFolder();
  writeFiles(root, { "compose.yml": "services:\n  a:\n    image: redis:7\n" });
  chmodSync(join(root, "compose.yml"), 0o000);
  const p = discover(root);
  chmodSync(join(root, "compose.yml"), 0o600);
  assert.deepEqual(p.composeProblems, [
    { path: "compose.yml", reason: "permission denied", messages: [], more: 0 },
  ]);
});

test("the environment of every service is kept, started or not, interpolated from .env", () => {
  const p = project({
    ".env": "REGISTRY_USER=ci\n",
    "docker-compose.yml": `services:
  app:
    build: .
    environment:
      APP_SIGNING_SECRET: sk_prod_c4e81d37
  worker:
    image: registry.example.invalid/worker:1
    environment:
      - WORKER_TOKEN=sk_prod_7b13e9f2
      - WORKER_USER=\${REGISTRY_USER}
  redis:
    image: valkey/valkey:8
    environment:
      REDIS_PASSWORD: sk_prod_0a1b2c3d
  plain:
    image: nginx:1.27
`,
  });
  assert.deepEqual(
    p.serviceEnvironments.map((e) => [e.service, Object.fromEntries(e.env)]),
    [
      ["app", { APP_SIGNING_SECRET: "sk_prod_c4e81d37" }],
      ["plain", {}],
      ["redis", { REDIS_PASSWORD: "sk_prod_0a1b2c3d" }],
      ["worker", { WORKER_TOKEN: "sk_prod_7b13e9f2", WORKER_USER: "ci" }],
    ],
  );
});

test("a service says which folder it builds and which file gave its command", () => {
  const p = project({
    "package.json": "{}",
    "compose.yaml": `services:
  short:
    build: ./services/api/
    command: node a.js
  long:
    build:
      context: .
      dockerfile: docker/Dockerfile
    entrypoint: ["node"]
  quoted:
    build: "."
  remote:
    build: https://example.invalid/repo.git
  variable:
    build: \${CONTEXT}
  outside:
    build: ../elsewhere
  absolute:
    build: /srv/app
  none:
    image: redis:7
`,
    "compose.override.yaml": `services:
  long:
    command: server.js
`,
  });

  const contexts = Object.fromEntries(
    p.services.map((s) => [s.name, s.buildContext]),
  );
  assert.deepEqual(contexts, {
    absolute: null,
    long: ".",
    none: null,
    outside: null,
    quoted: ".",
    remote: null,
    short: "services/api",
    variable: null,
  });
  const long = serviceOf(p, "long");
  assert.equal(long.entrypointFile, "compose.yaml");
  assert.equal(long.commandFile, "compose.override.yaml");
  assert.equal(serviceOf(p, "short").commandFile, "compose.yaml");
  assert.equal(serviceOf(p, "none").commandFile, "");
});
