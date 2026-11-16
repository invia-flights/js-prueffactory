// A package whose test environment points at a compose Service the Run does
// not start (an unknown family, a private registry, a build section) is
// marked: tests that need it will fail for reasons outside the project. The
// check is a heuristic over env files and Test code, read as text.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { project, tempFolder, writeFiles } from "./discovery.testutil.ts";
import { discover, type Project, type ServiceRef } from "./discovery.ts";

const composeWithMinio = `services:
  redis:
    image: valkey/valkey:8.1-alpine
  minio:
    image: quay.io/minio/minio:latest
  app:
    build: .
`;

function refsOf(p: Project): ServiceRef[] {
  const root = p.packages.find((x) => x.path === ".");
  assert.ok(root, "no root package");
  return root.serviceRefs;
}

test("an env file URL host naming a Service that is not started marks the package", () => {
  const p = project({
    "package.json": '{"scripts":{"test":"mocha"}}',
    "docker-compose.yml": composeWithMinio,
    "test/.test.env":
      "PORT=1\nTRANSLATION_HOST=http://minio:9000/translations\n",
  });
  assert.deepEqual(refsOf(p), [
    { service: "minio", file: "test/.test.env", line: 2 },
  ]);
});

test("a Service the Run starts is never a reference", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env": "REDIS_URL=redis://redis:6379\n",
  });
  assert.deepEqual(refsOf(p), []);
});

test("only a whole host name counts", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env":
      "A=http://minio-seed:9000\nB=http://minio.example.com/x\nC=see://minio2/\nD=http://xminio:1\n",
  });
  assert.deepEqual(refsOf(p), []);
});

test("an exact env value naming a Service counts", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    "config/test.env": '# comment\nexport S3_HOST="minio"\n',
  });
  assert.deepEqual(refsOf(p), [
    { service: "minio", file: "config/test.env", line: 2 },
  ]);
});

test("Test code naming a Service as a URL host counts", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    "test/s3.test.js": "const url = 'http://minio:9000/x'\n",
  });
  assert.deepEqual(refsOf(p), [
    { service: "minio", file: "test/s3.test.js", line: 1 },
  ]);
});

test("Source code and installed packages are not searched", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    "src/client.js": "const url = 'http://minio:9000/x'\n",
    "node_modules/x/config.env": "A=http://minio:9000\n",
    "node_modules/x/test/index.js": "http://minio:9000",
  });
  assert.deepEqual(refsOf(p), []);
});

test("env files at any depth belong to their nearest package", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    "packages/api/package.json": '{"name":"packages/api"}',
    "packages/api/.env.test": "S3=http://minio:9000\n",
  });
  assert.deepEqual(refsOf(p), []);
  const api = p.packages.find((x) => x.path === "packages/api");
  assert.deepEqual(
    api?.serviceRefs.map((r) => r.file),
    ["packages/api/.env.test"],
  );
});

test("a Service with a build section is also recognised", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env": "API=http://app:3000/\n",
  });
  assert.deepEqual(
    refsOf(p).map((r) => r.service),
    ["app"],
  );
});

test("credentials in front of the host do not hide it", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env": "A=http://key:secret@minio:9000/x\nB=http://key@minio/x\n",
    "test/other.env":
      "C=http://key:se@minio-seed:9000\nD=http://key:se@my.minio.example/\n",
  });
  assert.deepEqual(refsOf(p), [{ service: "minio", file: ".env", line: 1 }]);
});

// Evidence that a package uses a Service as a host (spec honest-test-results,
// ticket 15, findings T6 and G2): a value that only equals the name under
// another variable is none.

test("a value that only equals the name under a variable that is no host variable is no reference", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env": "POSTGRES_USER=app\nNODE_ENV=minio\n",
    "sub.env": 'export X="app" # app\nA=minio\n',
  });
  assert.deepEqual(refsOf(p), []);
});

test("an env value of a host variable that equals the name, with or without a port, is a reference", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env": "S3_ENDPOINT=minio:9000\nAPI_ADDR=app\n",
  });
  assert.deepEqual(refsOf(p), [
    { service: "minio", file: ".env", line: 1 },
    { service: "app", file: ".env", line: 2 },
  ]);
});

test("name:<port> under any variable is a reference, a port that is no number is none", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithMinio,
    ".env": "A=minio:abc\nB=minio:\nC=app:3000 # api\n",
  });
  assert.deepEqual(refsOf(p), [{ service: "app", file: ".env", line: 3 }]);
});

// The inline project the Go oracle recorded as "service references". The Go
// build read an env value that equals a name as a reference (A=minio in .env,
// export X="app" in sub/config/dev.env); the tool does not, so the oracle
// entry is gone and the answer is stated here (spec 17, G2).
test("references of the project the Go oracle recorded: only host evidence counts", () => {
  const root = tempFolder();
  writeFiles(root, {
    "package.json": "{}",
    "docker-compose.yml":
      'services:\n  minio:\n    image: quay.io/minio/minio\n  app:\n    build: .\n  redis:\n    image: redis:7\n  "bad name":\n    image: x/y\n  s3.local:\n    image: ghcr.io/x/s3\n',
    ".env": "A=minio\nB=http://s3.local:9000\n",
    "test/a.test.js":
      "fetch('https://app/x')\nconst r = 'redis://redis:6379'\n",
    "sub/package.json": '{"name":"sub"}',
    "sub/config/dev.env": 'export X="app" # app\n',
    "sub/test/x.spec.js": 'url: "http://minio"\r\n',
    "sub/node_modules/x.js": "http://minio:1",
  });
  writeFileSync(
    join(root, "test/bad.test.js"),
    Buffer.from([0xff, 0x20, ...Buffer.from("http://minio:1\n")]),
  );
  const p = discover(root);
  const refs = (path: string) =>
    p.packages.find((x) => x.path === path)?.serviceRefs;
  assert.deepEqual(refs("."), [
    { service: "s3.local", file: ".env", line: 2 },
    { service: "app", file: "test/a.test.js", line: 1 },
  ]);
  assert.deepEqual(refs("sub"), [
    { service: "minio", file: "sub/test/x.spec.js", line: 1 },
  ]);
});
