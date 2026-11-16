// These tests run the bundled fetch script with the host's node against
// local fake registries served from this test process, so they need no
// Docker and no network (Go: registry_script_test.go). The Docker tests of
// the CLI run the same script in the Node image of the project.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir } from "./checks.testutil.ts";
import { fillNpmrc, npmrcCases } from "./npmrc_cases.testutil.ts";
import { answered, readRegistryAnswers } from "./registry_answers.ts";
import type { RegistryAnswers } from "./registry_answers.ts";
import type { RegistryRequestPackage } from "./registry_data.ts";
import { registryDataScript } from "./registry_fetch.ts";

interface ScriptInput {
  npmrc: string;
  packages: RegistryRequestPackage[];
  concurrency?: number;
  request_timeout_ms?: number;
  deadline_ms?: number;
}

/**
 * httpsStandIn is a module the script loads before its own code (through
 * NODE_OPTIONS). It sends every request that the script makes with the https
 * module to a local server of the test over http, by the host name of the
 * request, so that a test can follow redirects to https hosts without a
 * certificate. Hosts that the map does not know get a refused connection.
 */
const httpsStandIn = `
const https = require("node:https");
const http = require("node:http");
const map = JSON.parse(process.env.JSPF_HTTPS_MAP || "{}");
https.request = (url, options, cb) => {
  const target = new URL(url);
  const port = map[target.host];
  if (port === undefined) {
    return http.request("http://127.0.0.1:1" + target.pathname, options, cb);
  }
  return http.request("http://127.0.0.1:" + port + target.pathname + target.search, options, cb);
};
`;

async function runRegistryScript(
  t: TestContext,
  input: ScriptInput,
  httpsHosts: Record<string, FakeRegistry> = {},
): Promise<RegistryAnswers> {
  const dir = tempDir(t);
  const script = join(dir, "registry-data.js");
  writeFileSync(script, registryDataScript);
  const inputFile = join(dir, "input.json");
  writeFileSync(inputFile, JSON.stringify(input));
  const standIn = join(dir, "https-stand-in.cjs");
  writeFileSync(standIn, httpsStandIn);
  const map: Record<string, string> = {};
  for (const [host, f] of Object.entries(httpsHosts)) {
    map[host] = f.url.slice(f.url.lastIndexOf(":") + 1);
  }
  // Nothing of the host's environment: the script must not need any.
  const out = await new Promise<Buffer>((resolve, reject) => {
    execFile(
      process.execPath,
      [script, inputFile],
      {
        env: {
          PATH: process.env.PATH ?? "",
          NODE_OPTIONS: "--require=" + standIn,
          JSPF_HTTPS_MAP: JSON.stringify(map),
        },
        encoding: "buffer",
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(`script failed: ${err.message}\n${stderr.toString()}`),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
  return readRegistryAnswers(out);
}

/** show prints an answer for the message of a failed assertion. */
function show(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    typeof x === "bigint" ? Number(x) : x instanceof Map ? [...x] : x,
  );
}

interface SeenRequest {
  path: string;
  accept: string;
  authorization: string;
}

/** FakeRegistry serves packuments from a map and records what it was asked. */
class FakeRegistry {
  readonly server: Server;
  url = "";
  requests: SeenRequest[] = [];
  inFlight = 0;
  peak = 0;
  delayMs = 0;

  constructor(
    handler?: (req: IncomingMessage, res: ServerResponse) => void,
    packuments: Record<string, string> = {},
  ) {
    this.server = createServer((req, res) => {
      if (handler !== undefined) {
        handler(req, res);
        return;
      }
      this.inFlight++;
      this.peak = Math.max(this.peak, this.inFlight);
      const path = new URL(req.url ?? "/", "http://x").pathname;
      this.requests.push({
        path,
        accept: req.headers.accept ?? "",
        authorization: req.headers.authorization ?? "",
      });
      setTimeout(() => {
        this.inFlight--;
        const name = decodeURIComponent(path.slice(1));
        const doc = packuments[name];
        if (doc === undefined) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end(`{"error":"not found"}\n`);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(doc);
      }, this.delayMs);
    });
  }

  host(): string {
    return this.url.slice("http://".length);
  }

  seen(path: string): SeenRequest[] {
    return this.requests.filter((r) => r.path === path);
  }
}

async function listen(t: TestContext, f: FakeRegistry): Promise<FakeRegistry> {
  await new Promise<void>((resolve) => {
    f.server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = f.server.address() as AddressInfo;
  f.url = `http://127.0.0.1:${String(port)}`;
  t.after(() => {
    f.server.closeAllConnections();
    f.server.close();
  });
  return f;
}

function newFakeRegistry(
  t: TestContext,
  packuments: Record<string, string>,
): Promise<FakeRegistry> {
  return listen(t, new FakeRegistry(undefined, packuments));
}

/**
 * integrityOf is the integrity hash that oldPackument lists for a version,
 * and that pkg() puts into the lockfile data of the version it asks for.
 */
const integrityOf: Record<string, string> = {
  "1.0.0": "sha512-first-one",
  "1.5.0": "sha512-first-five",
  "2.0.0": "sha512-second-one",
};

const oldPackument = `{
	"dist-tags": {"latest": "2.0.0"},
	"versions": {
		"1.0.0": {"deprecated": "use 2.x instead", "dist": {"integrity": "sha512-first-one"}},
		"1.5.0": {"dist": {"integrity": "sha512-first-five"}},
		"2.0.0": {"dist": {"integrity": "sha512-second-one"}}
	},
	"time": {"1.0.0": "2020-01-01T00:00:00.000Z", "2.0.0": "2023-06-01T00:00:00.000Z"}
}`;

const pkg = (
  name: string,
  versions = ["1.0.0"],
  direct = false,
): RegistryRequestPackage => ({
  name,
  versions,
  direct,
  locked: versions.map((version) => ({
    version,
    integrity: integrityOf[version] ?? "",
    resolved_host: "",
  })),
});

test("the script reads deprecation texts and asks for the abbreviated packument unless direct", async (t) => {
  const reg = await newFakeRegistry(t, {
    transitive: oldPackument,
    direct: oldPackument,
  });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [
      pkg("transitive", ["1.0.0", "1.5.0"]),
      pkg("direct", ["1.0.0"], true),
    ],
  });

  const tr = got.byName.get("transitive");
  assert.ok(tr && answered(tr));
  assert.equal(tr.latest, "2.0.0");
  assert.equal(tr.versions.get("1.0.0")?.deprecated, "use 2.x instead");
  assert.equal(tr.versions.get("1.5.0")?.deprecated, "");
  assert.equal(
    tr.versions.get("1.0.0")?.published,
    "",
    "the abbreviated packument has no times",
  );
  assert.equal(tr.registry, reg.host(), "the registry is the host");
  const di = got.byName.get("direct");
  assert.equal(
    di?.versions.get("1.0.0")?.published,
    "2020-01-01T00:00:00.000Z",
  );
  assert.equal(di.versions.get("2.0.0")?.published, "2023-06-01T00:00:00.000Z");
  assert.ok(
    reg
      .seen("/transitive")[0]
      ?.accept.startsWith("application/vnd.npm.install-v1+json"),
    "a transitive package gets the abbreviated packument",
  );
  assert.equal(reg.seen("/direct")[0]?.accept, "application/json");
  assert.ok(got.fetchedAt);
  assert.ok(Date.now() - got.fetchedAt.getTime() < 60_000);
});

test("the script sends the scope's registry its own credentials and no other one", async (t) => {
  const pub = await newFakeRegistry(t, { plain: oldPackument });
  const priv = await newFakeRegistry(t, { "@priv/pkg": oldPackument });
  const npmrc =
    "registry=" +
    pub.url +
    "/\n" +
    "@priv:registry=" +
    priv.url +
    "/\n" +
    "//" +
    priv.host() +
    "/:_authToken=s3cret-token\n" +
    "; a comment\n";

  const got = await runRegistryScript(t, {
    npmrc,
    packages: [pkg("plain"), pkg("@priv/pkg")],
  });

  for (const name of ["plain", "@priv/pkg"]) {
    const a = got.byName.get(name);
    assert.ok(a && answered(a), name);
  }
  const r = priv.seen("/@priv%2fpkg");
  assert.equal(r.length, 1, "the scoped name is encoded");
  assert.equal(r[0]?.authorization, "Bearer s3cret-token");
  const p = pub.seen("/plain");
  assert.equal(p.length, 1);
  assert.equal(
    p[0]?.authorization,
    "",
    "no credentials to the public registry",
  );
  assert.ok(
    !got.packages
      .flatMap((a) => [
        a.name,
        a.registry,
        a.error,
        a.latest,
        a.latestDeprecated,
        ...[...a.versions.values()].flatMap((v) => [v.deprecated, v.published]),
      ])
      .join("\n")
      .includes("s3cret-token"),
    "the output contains the token",
  );
});

test("a credential from an unset variable is no credential", async (t) => {
  const reg = await newFakeRegistry(t, { p: oldPackument });

  await runRegistryScript(t, {
    npmrc:
      "registry=" +
      reg.url +
      "/\n//" +
      reg.host() +
      "/:_authToken=${NPM_TOKEN_NOT_SET_ANYWHERE}\n",
    packages: [pkg("p")],
  });

  const r = reg.seen("/p");
  assert.equal(r.length, 1);
  assert.equal(r[0]?.authorization, "");
});

test("a .npmrc line of many unclosed ${ is read in linear time", async (t) => {
  const reg = await newFakeRegistry(t, { p: oldPackument });

  // 60,000 openers without a closing brace: a pattern that scans to the end
  // of the line from each of them needs seconds for this, a linear read ms.
  const started = performance.now();
  await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\nnote=" + "${".repeat(60_000) + "\n",
    packages: [pkg("p")],
  });

  assert.equal(reg.seen("/p").length, 1);
  assert.ok(
    performance.now() - started < 2000,
    "the line took " + String(performance.now() - started) + " ms",
  );
});

test("refusals and missing packages are unknown with their status", async (t) => {
  const reg = await newFakeRegistry(t, { found: oldPackument });
  const refusing = await listen(
    t,
    new FakeRegistry((_req, res) => {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("no\n");
    }),
  );

  const got = await runRegistryScript(t, {
    npmrc:
      "registry=" + reg.url + "/\n@closed:registry=" + refusing.url + "/\n",
    packages: [pkg("found"), pkg("missing"), pkg("@closed/x")],
  });

  const found = got.byName.get("found");
  assert.ok(found && answered(found));
  const missing = got.byName.get("missing");
  assert.ok(missing && !answered(missing));
  assert.equal(missing.httpStatus, 404n);
  const closed = got.byName.get("@closed/x");
  assert.ok(closed && !answered(closed));
  assert.equal(closed.httpStatus, 403n);
});

test("an unreachable registry is unknown with the connection error", async (t) => {
  const dead = await listen(t, new FakeRegistry());
  const url = dead.url;
  await new Promise<void>((resolve) =>
    dead.server.close(() => {
      resolve();
    }),
  );

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + url + "/\n",
    packages: [pkg("p")],
  });

  const p = got.byName.get("p");
  assert.ok(p && !answered(p));
  assert.equal(p.error, "ECONNREFUSED");
  assert.equal(p.httpStatus, 0n);
});

test("a request that hangs ends in a timeout", async (t) => {
  const hang = await listen(
    t,
    new FakeRegistry(() => {
      // never answers
    }),
  );
  const started = Date.now();

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + hang.url + "/\n",
    request_timeout_ms: 300,
    packages: [pkg("p")],
  });

  const p = got.byName.get("p");
  assert.ok(p && !answered(p));
  assert.equal(p.error, "timeout");
  assert.ok(Date.now() - started < 10_000, "took too long for a 300 ms limit");
});

function names(prefix: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      prefix +
        String.fromCharCode(0x61 + (i % 26)) +
        String.fromCharCode(0x61 + Math.floor(i / 26)),
    );
  }
  return out;
}

test("at most eight requests run at once", async (t) => {
  const all = names("pkg", 40);
  const reg = await newFakeRegistry(
    t,
    Object.fromEntries(all.map((n) => [n, oldPackument])),
  );
  reg.delayMs = 80;
  const asked = all.map((n) => pkg(n));

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: asked,
    concurrency: 100,
  });

  assert.deepEqual(got.unknownNames(asked), []);
  assert.ok(
    reg.peak <= 8 && reg.peak >= 2,
    `peak concurrency = ${String(reg.peak)}`,
  );
});

test("packages not answered when the step deadline passes are unknown", async (t) => {
  const all = names("slow", 30);
  const reg = await newFakeRegistry(
    t,
    Object.fromEntries(all.map((n) => [n, oldPackument])),
  );
  reg.delayMs = 400;
  const asked = all.map((n) => pkg(n));
  const started = Date.now();

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: asked,
    deadline_ms: 1000,
  });

  const unknown = got.unknownNames(asked);
  assert.ok(
    unknown.length > 0 && unknown.length < asked.length,
    `unknown = ${String(unknown.length)} of ${String(asked.length)}, want some answered and some cut off`,
  );
  for (const name of unknown) {
    assert.equal(got.byName.get(name)?.error, "deadline", name);
  }
  assert.ok(Date.now() - started < 8000, "took too long for a 1 s deadline");
});

// --- the identity of an answer (spec checks-find-what-they-say, X7) ---

type Locked = RegistryRequestPackage["locked"];

const lockedAt = (
  version: string,
  integrity: string,
  resolvedHost: string,
): Locked[number] => ({ version, integrity, resolved_host: resolvedHost });

const only = (
  name: string,
  locked: Locked,
  direct = false,
): RegistryRequestPackage => ({
  name,
  versions: locked.map((l) => l.version),
  direct,
  locked,
});

test("a package locked from a private host is unknown when the asked registry lists the name with other versions only", async (t) => {
  const reg = await newFakeRegistry(t, { "acme-internal-tools": oldPackument });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [
      only("acme-internal-tools", [
        lockedAt("2.3.1", "sha512-private-build", "npm.acme-private.example"),
      ]),
    ],
  });

  const a = got.byName.get("acme-internal-tools");
  assert.ok(a && !answered(a), "the public package is not the locked one");
  assert.equal(a.error, "not_the_locked_package");
  assert.equal(a.latest, "", "the public latest is not reported");
});

test("a listed version with another integrity hash is not the locked package", async (t) => {
  const reg = await newFakeRegistry(t, { p: oldPackument });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [only("p", [lockedAt("1.0.0", "sha512-another-build", "")])],
  });

  const a = got.byName.get("p");
  assert.ok(a && !answered(a));
  assert.equal(a.error, "not_the_locked_package");
});

test("a lockfile written through a mirror keeps its answer when the integrity hash is the registry's", async (t) => {
  const reg = await newFakeRegistry(t, { p: oldPackument });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [
      only("p", [lockedAt("1.0.0", "sha512-first-one", "mirror.example.test")]),
    ],
  });

  const a = got.byName.get("p");
  assert.ok(a && answered(a), show(a));
  assert.equal(a.versions.get("1.0.0")?.deprecated, "use 2.x instead");
  assert.equal(a.latest, "2.0.0");
});

test("an integrity hash may be one of several, and a sha1 shasum stands in for a registry without integrity", async (t) => {
  // sha1 of "x" in hex, and the same hash as a lockfile writes it.
  const shasum = "11f6ad8ec52a2984abaafd7c3b516503785c2072";
  const sha1 = "sha1-" + Buffer.from(shasum, "hex").toString("base64");
  const reg = await newFakeRegistry(t, {
    old: `{"dist-tags": {"latest": "1.0.0"}, "versions": {"1.0.0": {"dist": {"shasum": "${shasum}"}}}}`,
    multi: oldPackument,
  });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [
      only("old", [lockedAt("1.0.0", sha1, "")]),
      only("multi", [lockedAt("1.0.0", "sha1-other sha512-first-one", "")]),
    ],
  });

  for (const name of ["old", "multi"]) {
    const a = got.byName.get(name);
    assert.ok(a && answered(a), name + ": " + show(a));
  }
});

test("an entry without an integrity hash counts when its resolved host is the asked registry", async (t) => {
  const reg = await newFakeRegistry(t, {
    same: oldPackument,
    elsewhere: oldPackument,
    unresolved: oldPackument,
  });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [
      only("same", [lockedAt("1.0.0", "", reg.host())]),
      only("elsewhere", [lockedAt("1.0.0", "", "npm.acme-private.example")]),
      only("unresolved", [lockedAt("1.0.0", "", "")]),
    ],
  });

  const same = got.byName.get("same");
  assert.ok(same && answered(same));
  for (const name of ["elsewhere", "unresolved"]) {
    const a = got.byName.get(name);
    assert.ok(a && !answered(a), name);
    assert.equal(a.error, "not_the_locked_package", name);
  }
});

test("an entry without an integrity hash and without a resolved address counts when its name maps to the public registry", async (t) => {
  const pub = await newFakeRegistry(t, { plain: oldPackument });
  const priv = await newFakeRegistry(t, { "@acme/scoped": oldPackument });

  const got = await runRegistryScript(
    t,
    {
      npmrc: "@acme:registry=" + priv.url + "/\n",
      packages: [
        only("plain", [lockedAt("1.0.0", "", "")]),
        only("@acme/scoped", [lockedAt("1.0.0", "", "")]),
      ],
    },
    { "registry.npmjs.org": pub },
  );

  const plain = got.byName.get("plain");
  assert.ok(plain && answered(plain), show(plain));
  const scoped = got.byName.get("@acme/scoped");
  assert.ok(scoped && !answered(scoped), "a scope of the .npmrc is not public");
  assert.equal(scoped.error, "not_the_locked_package");
});

test("when only some locked versions of a name are the registry's the others are named", async (t) => {
  const reg = await newFakeRegistry(t, { p: oldPackument });

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + reg.url + "/\n",
    packages: [
      only("p", [
        lockedAt("1.0.0", "sha512-first-one", ""),
        lockedAt("1.5.0", "sha512-from-elsewhere", ""),
      ]),
    ],
  });

  const a = got.byName.get("p");
  assert.ok(a && answered(a));
  assert.deepEqual([...a.notLocked], ["1.5.0"]);
  assert.equal(a.versions.get("1.0.0")?.deprecated, "use 2.x instead");
  assert.equal(a.versions.has("1.5.0"), false);
});

// --- redirects (X17) ---

/**
 * chain answers a request with a redirect to location(path), or with the
 * packument when location says undefined, and records the request.
 */
function chain(
  seen: SeenRequest[],
  location: (path: string) => string | undefined,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    seen.push({
      path,
      accept: req.headers.accept ?? "",
      authorization: req.headers.authorization ?? "",
    });
    const to = location(path);
    if (to === undefined) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(oldPackument);
      return;
    }
    res.writeHead(301, { location: to });
    res.end();
  };
}

/** redirectingTo is a registry whose every answer is a redirect to location. */
function redirectingTo(status: number, location: string): FakeRegistry {
  return new FakeRegistry((_req, res) => {
    res.writeHead(status, { location });
    res.end();
  });
}

test("a registry that redirects to an https address is followed, without the credentials of the first host", async (t) => {
  const seenB: SeenRequest[] = [];
  const b = await listen(t, new FakeRegistry(chain(seenB, () => undefined)));
  const a = await listen(t, redirectingTo(301, "https://b.example.test/p"));

  const got = await runRegistryScript(
    t,
    {
      npmrc:
        "registry=" + a.url + "/\n//" + a.host() + "/:_authToken=s3cret-a\n",
      packages: [pkg("p")],
    },
    { "b.example.test": b },
  );

  const p = got.byName.get("p");
  assert.ok(p && answered(p), show(p));
  assert.equal(seenB.length, 1);
  assert.equal(seenB[0]?.authorization, "", "the token went to another host");
});

test("a redirect to a host that has its own credentials sends those and not the first host's", async (t) => {
  const seenB: SeenRequest[] = [];
  const b = await listen(t, new FakeRegistry(chain(seenB, () => undefined)));
  const a = await listen(t, redirectingTo(302, "https://b.example.test/p"));

  await runRegistryScript(
    t,
    {
      npmrc:
        "registry=" +
        a.url +
        "/\n//" +
        a.host() +
        "/:_authToken=s3cret-a\n//b.example.test/:_authToken=s3cret-b\n",
      packages: [pkg("p")],
    },
    { "b.example.test": b },
  );

  assert.equal(seenB[0]?.authorization, "Bearer s3cret-b");
});

test("the script follows five redirects and not a sixth", async (t) => {
  // /r1 to /r5 and /s1 to /s6 redirect to the next number, and the last
  // number answers. The first host's own redirect is the first one, so the
  // r chain is five redirects in all and the s chain six.
  const last: Record<string, number> = { r: 5, s: 6 };
  const next = (path: string): string | undefined => {
    const m = /^\/([rs])(\d+)$/.exec(path);
    const n = Number(m?.[2]);
    return n < (last[m?.[1] ?? ""] ?? 0)
      ? `https://b.example.test/${m?.[1] ?? ""}${String(n + 1)}`
      : undefined;
  };
  const b = await listen(t, new FakeRegistry(chain([], next)));
  const five = await listen(t, redirectingTo(301, "https://b.example.test/r1"));
  const six = await listen(t, redirectingTo(301, "https://b.example.test/s1"));

  const gotFive = await runRegistryScript(
    t,
    { npmrc: "registry=" + five.url + "/\n", packages: [pkg("p")] },
    { "b.example.test": b },
  );
  const gotSix = await runRegistryScript(
    t,
    { npmrc: "registry=" + six.url + "/\n", packages: [pkg("p")] },
    { "b.example.test": b },
  );

  const p5 = gotFive.byName.get("p");
  assert.ok(p5 && answered(p5), show(p5));
  const p6 = gotSix.byName.get("p");
  assert.ok(p6 && !answered(p6));
  assert.equal(p6.error, "too_many_redirects");
});

test("a redirect to an http address is not followed", async (t) => {
  const seenB: SeenRequest[] = [];
  const b = await listen(t, new FakeRegistry(chain(seenB, () => undefined)));
  const a = await listen(t, redirectingTo(301, b.url + "/p"));

  const got = await runRegistryScript(t, {
    npmrc: "registry=" + a.url + "/\n",
    packages: [pkg("p")],
  });

  const p = got.byName.get("p");
  assert.ok(p && !answered(p));
  assert.equal(p.error, "redirect_not_followed");
  assert.equal(seenB.length, 0, "the http address was asked");
});

// --- a registry value that is no URL (X17) ---

test("a registry value that is no http or https URL gives its packages their own cause and the others are answered", async (t) => {
  const pub = await newFakeRegistry(t, { fine: oldPackument });

  const got = await runRegistryScript(t, {
    npmrc:
      "registry=" +
      pub.url +
      "/\n@broken:registry=not a url\n@ftp:registry=ftp://files.example.test/\n",
    packages: [pkg("fine"), pkg("@broken/x"), pkg("@ftp/y")],
  });

  const fine = got.byName.get("fine");
  assert.ok(fine && answered(fine));
  for (const name of ["@broken/x", "@ftp/y"]) {
    const a = got.byName.get(name);
    assert.ok(a && !answered(a), name);
    assert.equal(a.error, "registry_url_invalid", name);
  }
});

test("a default registry that is no URL gives every unscoped package the cause", async (t) => {
  const got = await runRegistryScript(t, {
    npmrc: "registry=not a url\n",
    packages: [pkg("p")],
  });

  const p = got.byName.get("p");
  assert.ok(p && !answered(p));
  assert.equal(p.error, "registry_url_invalid");
});

// The helper reads .npmrc text with its own code, because it runs in the
// container and cannot import the tool's parser. The shared table of cases
// (npmrc_cases.testutil.ts) holds what both must read: the tool's side runs in
// npmrc_table.test.ts. A failed comparison names the case and never prints a
// value of it, because the credentials in the table are secrets.
for (const c of npmrcCases) {
  test(`the helper reads the .npmrc case: ${c.name}`, async (t) => {
    const reg = await newFakeRegistry(t, {});
    const secrets = c.secrets.map((s) => fillNpmrc(s, reg.url));

    const got = await runRegistryScript(t, {
      npmrc: fillNpmrc(c.npmrc, reg.url),
      packages: [pkg(c.helper.ask)],
    });

    const seen = reg.requests.map((r) => [r.path, r.authorization] as const);
    const wantAuthorization = fillNpmrc(c.helper.authorization, reg.url);
    assert.ok(
      seen.length === 1 &&
        seen[0]?.[0] === c.helper.path &&
        seen[0][1] === wantAuthorization,
      `case "${c.name}": the helper asked ${String(seen.length)} times; the path or the Authorization header is not the one of the table`,
    );
    const printed = show(got.packages);
    assert.ok(
      !secrets.some((s) => printed.includes(s)),
      `case "${c.name}": the output of the helper holds a secret of the case`,
    );
  });
}
