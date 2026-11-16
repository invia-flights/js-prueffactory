"use strict";
// Embedded helper of the registry-data step (deps.deprecated, deps.outdated). It
// asks the npm registry about the packages of a lockfile and prints one JSON
// document on stdout. It reads its input from the JSON file named by argv[2].
//
// Input:  { npmrc, packages: [{ name, versions, direct, locked }], concurrency,
//           request_timeout_ms, deadline_ms }
//   npmrc     the text of the project's .npmrc, or ""
//   locked    for every locked version: { version, integrity, resolved_host },
//             the integrity hash of the lockfile entry ("" when it has none)
//             and the host of its `resolved` address ("" when it has none).
//             An answer counts for a version only when the registry lists
//             it with that hash, whatever the host: a lockfile written
//             through a mirror keeps its answers. An entry without a hash
//             counts when the registry lists the version and the entry's
//             host is the registry that was asked, or when the entry has no
//             `resolved` and the registry that was asked is the public one.
//   direct    true for a direct dependency: it gets the full packument, which
//             has publication times. Every other package gets the abbreviated
//             packument, which has the per-version deprecation text.
//   deadline_ms  how long the whole step may take; packages that are not
//             answered by then are unknown with the error "deadline"
// Output: { fetched_at, packages: [{ name, status, registry, http_status, error,
//           latest, latest_deprecated, not_locked: [<version>],
//           versions: { <version>: { deprecated, published } } }] }
//   error     for an unknown package a code such as ENOTFOUND, timeout,
//             deadline, invalid_json, too_many_redirects,
//             redirect_not_followed, not_the_locked_package (the registry
//             does not list any asked version with the locked identity) or
//             registry_url_invalid (the `registry` setting that decides the
//             package's registry is no http or https URL)
//   not_locked  the asked versions of an answered package that the registry
//             does not list with the locked identity
//
// A package's registry is resolved the way npm does it: the scope's
// `@scope:registry`, otherwise `registry`, otherwise the public registry. The
// credentials are those of the .npmrc entry whose `//host/path/` prefix matches
// the registry, and a `${VAR}` that is not set means no credential. Nothing of
// the host's environment gets here, and no secret is ever printed. A request
// follows at most 5 redirects, and only to https addresses; credentials go
// to the host they were configured for and to no other one.

const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");

const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const concurrency = Math.max(1, Math.min(8, input.concurrency || 8));
const requestTimeoutMs = input.request_timeout_ms || 30000;
const deadline = Date.now() + (input.deadline_ms || 270000);
const maxBody = 128 * 1024 * 1024;
const maxText = 16 * 1024;

const ABBREVIATED =
  "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";
const FULL = "application/json";

// --- .npmrc ---

// nextReference finds the next ${name} at or after pos, where name is one or
// more characters that are not "}", or returns null. It searches with indexOf
// and not with /\$\{([^}]+)\}/: on a line of many "${" and no "}" that pattern
// scans to the end of the line from each one, which is quadratic. Once no "}"
// follows, no reference can follow either.
function nextReference(value, pos) {
  let open = value.indexOf("${", pos);
  while (open >= 0) {
    const close = value.indexOf("}", open + 2);
    if (close < 0) return null;
    if (close > open + 2) {
      return {
        index: open,
        text: value.slice(open, close + 1),
        name: value.slice(open + 2, close),
      };
    }
    open = value.indexOf("${", open + 1);
  }
  return null;
}

function interpolate(value) {
  // Each ${name} is found without a pattern that starts at every backslash:
  // a long run of backslashes would make that quadratic. The backslashes in
  // front of a match are counted by walking back from it.
  let missing = false;
  let out = "";
  let from = 0;
  let m;
  while ((m = nextReference(value, from)) !== null) {
    let slashes = 0;
    while (m.index - slashes > from && value[m.index - slashes - 1] === "\\")
      slashes++;
    out += value.slice(from, m.index - slashes);
    from = m.index + m.text.length;
    if (slashes % 2) {
      out += "\\" + m.text;
      continue;
    }
    const v = process.env[m.name];
    if (v === undefined) {
      missing = true;
      continue;
    }
    out += "\\".repeat(slashes / 2) + v;
  }
  out += value.slice(from);
  return missing ? null : out;
}

// parseNpmrc is the helper's own reading of an .npmrc: it runs in the container
// and cannot import the tool's parser (`parseNpmrc` of internal/redact/npmrc.ts).
// Both are tested against one table of cases, internal/checks/npmrc_cases.testutil.ts
// (run by internal/checks/registry_script.test.ts and npmrc_table.test.ts). A
// change to how a line is read here needs its case in that table, so that the
// tool's parser is held to it too.
function parseNpmrc(text) {
  const config = new Map();
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === ";" || line[0] === "#") continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1);
    config.set(key, interpolate(value));
  }
  return config;
}

const npmrc = parseNpmrc(input.npmrc);
const defaultRegistry = "https://registry.npmjs.org/";
// The two host names of the public registry; npm treats both as it.
const publicHosts = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);
const maxRedirects = 5;

// registryFor returns the registry URL of a package, with a trailing slash,
// or null when the setting that decides it is no http or https URL.
function registryFor(name) {
  let value = "";
  if (name[0] === "@") {
    const scope = name.slice(0, name.indexOf("/"));
    value = npmrc.get(scope + ":registry") || "";
  }
  if (!value) value = npmrc.get("registry") || defaultRegistry;
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return withSlash(value);
}

function withSlash(u) {
  return u.endsWith("/") ? u : u + "/";
}

// credentials returns the Authorization header value for a registry URL, or
// null. npm looks the entries up under `//host[:port]/path/`, from the longest
// path to the shortest. The entries that name no host (`_authToken` and the
// like) are the registry's own and are used only when global is true.
function credentials(registryUrl, global) {
  const u = new URL(registryUrl);
  // A redirect target is a package's address, not a registry's: the entries
  // are looked up from its folder up.
  let path = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
  for (;;) {
    const nerf = "//" + u.host + path;
    const token = npmrc.get(nerf + ":_authToken");
    if (token) return "Bearer " + token;
    const auth = npmrc.get(nerf + ":_auth");
    if (auth) return "Basic " + auth;
    const user = npmrc.get(nerf + ":username");
    const pass = npmrc.get(nerf + ":_password");
    if (user && pass)
      return (
        "Basic " +
        Buffer.from(
          user + ":" + Buffer.from(pass, "base64").toString("utf8"),
        ).toString("base64")
      );
    if (path === "/" || path === "") break;
    if (path.endsWith("/"))
      path = path.slice(
        0,
        (path.length >= 2 ? path.lastIndexOf("/", path.length - 2) : -1) + 1,
      );
    if (path === "") path = "/";
  }
  if (!global) return null;
  const token = npmrc.get("_authToken");
  if (token) return "Bearer " + token;
  const auth = npmrc.get("_auth");
  if (auth) return "Basic " + auth;
  return null;
}

const strictSsl = npmrc.get("strict-ssl") !== "false";

// --- requests ---

class Failure extends Error {
  constructor(error, httpStatus) {
    super(error || "HTTP " + httpStatus);
    this.error = error || "";
    this.httpStatus = httpStatus || 0;
  }
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

// request makes one request and resolves with { status, location, body } for
// a 2xx answer or a redirect, and rejects with a Failure for anything else.
function request(target, accept, auth) {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === "http:" ? http : https;
    const headers = {
      accept,
      "user-agent": "js-prueffactory registry-data",
      "accept-encoding": "identity",
    };
    if (auth) headers.authorization = auth;
    const options = { method: "GET", headers, timeout: requestTimeoutMs };
    if (target.protocol === "https:" && !strictSsl)
      options.rejectUnauthorized = false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Failure("deadline"));
    let done = false;
    const finish = (fn, v) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        fn(v);
      }
    };
    const req = lib.request(target, options, (res) => {
      if (redirectStatuses.has(res.statusCode)) {
        const location = res.headers.location;
        res.resume();
        finish(resolve, {
          status: res.statusCode,
          location: typeof location === "string" ? location : "",
          body: "",
        });
        return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxBody) {
          req.destroy();
          finish(reject, new Failure("too_large"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300)
          finish(resolve, {
            status: res.statusCode,
            location: "",
            body: Buffer.concat(chunks).toString("utf8"),
          });
        else finish(reject, new Failure("", res.statusCode));
      });
      res.on("error", (e) => finish(reject, new Failure(e.code || "error")));
    });
    // The step's own deadline and the per-request limit, whichever is first.
    const timer = setTimeout(
      () => {
        const why = deadline - Date.now() <= 0 ? "deadline" : "timeout";
        req.destroy();
        finish(reject, new Failure(why));
      },
      Math.min(remaining, requestTimeoutMs),
    );
    req.on("timeout", () => {
      req.destroy();
      finish(reject, new Failure("timeout"));
    });
    req.on("error", (e) => finish(reject, new Failure(e.code || "error")));
    req.end();
  });
}

// get asks a registry for a package and follows at most maxRedirects
// redirects, each to an https address. The first request carries the
// registry's credentials; a later one carries only the credentials that the
// .npmrc configures for its own host, so a redirect never takes a token to
// another host.
async function get(registryUrl, name, accept) {
  let target = new URL(registryUrl + name.replace("/", "%2f"));
  const first = credentials(registryUrl, true);
  const firstHost = target.host;
  for (let redirects = 0; ; redirects++) {
    const auth =
      redirects === 0 || target.host === firstHost
        ? first
        : credentials(target.href, false);
    const answer = await request(target, accept, auth);
    if (answer.status < 300 || answer.status >= 400) return answer.body;
    if (redirects === maxRedirects)
      throw new Failure("too_many_redirects", answer.status);
    let next;
    try {
      next = new URL(answer.location, target);
    } catch {
      throw new Failure("redirect_not_followed", answer.status);
    }
    if (next.protocol !== "https:")
      throw new Failure("redirect_not_followed", answer.status);
    target = next;
  }
}

// getWithRetry tries once more after a connection problem, a server error or
// HTTP 429. Refusals (401, 403, 404) are answers and are not retried.
async function getWithRetry(registryUrl, name, accept) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await get(registryUrl, name, accept);
    } catch (e) {
      const retry =
        attempt < 2 &&
        e.error !== "deadline" &&
        (e.httpStatus === 0 || e.httpStatus === 429 || e.httpStatus >= 500);
      if (!retry) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function text(v) {
  if (typeof v === "string")
    return v.length > maxText ? v.slice(0, maxText) : v;
  if (v === true) return "deprecated";
  return "";
}

// --- the identity of an answer ---

function hashesOf(entry) {
  const out = new Set();
  const dist = entry && typeof entry.dist === "object" ? entry.dist : null;
  if (!dist) return out;
  if (typeof dist.integrity === "string")
    for (const h of dist.integrity.split(/\s+/)) if (h) out.add(h);
  if (typeof dist.shasum === "string" && /^[0-9a-fA-F]{40}$/.test(dist.shasum))
    out.add("sha1-" + Buffer.from(dist.shasum, "hex").toString("base64"));
  return out;
}

function withoutDefaultPort(host) {
  return host.toLowerCase().replace(/:(443|80)$/, "");
}

// isLocked says whether the registry's entry for a version is the package
// the lockfile locks: the same integrity hash, or for an entry without a
// hash the host rule of the header.
function isLocked(lock, entry, registryHost) {
  if (!entry || typeof entry !== "object") return false;
  if (lock.integrity) {
    const theirs = hashesOf(entry);
    return lock.integrity.split(/\s+/).some((h) => h && theirs.has(h));
  }
  if (lock.resolved_host)
    return (
      withoutDefaultPort(lock.resolved_host) ===
      withoutDefaultPort(registryHost)
    );
  return publicHosts.has(registryHost.toLowerCase());
}

async function answer(pkg) {
  const registry = registryFor(pkg.name);
  if (registry === null)
    return {
      name: pkg.name,
      status: "unknown",
      registry: "",
      error: "registry_url_invalid",
    };
  const registryHost = new URL(registry).host;
  const base = { name: pkg.name, registry: registryHost };
  try {
    const body = await getWithRetry(
      registry,
      pkg.name,
      pkg.direct ? FULL : ABBREVIATED,
    );
    const doc = JSON.parse(body);
    const versions =
      doc.versions && typeof doc.versions === "object" ? doc.versions : {};
    const times =
      pkg.direct && doc.time && typeof doc.time === "object" ? doc.time : {};
    const latest =
      doc["dist-tags"] && typeof doc["dist-tags"].latest === "string"
        ? doc["dist-tags"].latest
        : "";
    const locked = Array.isArray(pkg.locked)
      ? pkg.locked
      : (pkg.versions || []).map((version) => ({ version }));
    const wanted = new Set();
    const notLocked = [];
    for (const lock of locked) {
      const entry = Object.hasOwn(versions, lock.version)
        ? versions[lock.version]
        : undefined;
      if (isLocked(lock, entry, registryHost)) wanted.add(lock.version);
      else notLocked.push(lock.version);
    }
    if (locked.length > 0 && wanted.size === 0)
      return {
        ...base,
        status: "unknown",
        error: "not_the_locked_package",
        not_locked: notLocked,
      };
    if (latest) wanted.add(latest);
    const out = {};
    for (const v of wanted) {
      const entry = {
        deprecated: versions[v] ? text(versions[v].deprecated) : "",
        published: "",
      };
      if (typeof times[v] === "string") entry.published = times[v];
      out[v] = entry;
    }
    const result = {
      ...base,
      status: "ok",
      latest,
      latest_deprecated:
        latest && versions[latest] ? text(versions[latest].deprecated) : "",
      versions: out,
    };
    if (notLocked.length > 0) result.not_locked = notLocked;
    return result;
  } catch (e) {
    if (e instanceof SyntaxError)
      return { ...base, status: "unknown", error: "invalid_json" };
    return {
      ...base,
      status: "unknown",
      http_status: e.httpStatus || 0,
      error: e.error || "error",
    };
  }
}

async function main() {
  const packages = input.packages || [];
  const results = new Array(packages.length);
  let next = 0;
  const worker = async () => {
    while (next < packages.length) {
      const i = next++;
      results[i] = await answer(packages[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, packages.length) }, worker),
  );
  process.stdout.write(
    JSON.stringify({ fetched_at: new Date().toISOString(), packages: results }),
  );
}

main().catch((e) => {
  process.stderr.write(String((e && e.stack) || e) + "\n");
  process.exit(1);
});
