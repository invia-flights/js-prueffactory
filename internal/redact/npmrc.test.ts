import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";

import { decodeStdBase64, npmrcValues, snapshotNpmrcValues } from "./npmrc.ts";
import { fromBase64, goOracle } from "./oracle.testutil.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("npmrcValues", () => {
  // Go: TestNpmrcValuesCollectsTokensAndPasswords
  test("collects tokens and passwords", () => {
    const enc = b64("s3cr3t-pa55word");
    const auth = b64("ci-user:another-s3cret");
    const data = Buffer.from(`# a comment
registry=https://registry.npmjs.org/
//registry.npmjs.org/:_authToken=npm_tY7bK2mQx9LwZ4VnR8sCdJhP3aEuG6oXiFAq
; another comment
//npm.example.com/:_authToken="quoted-token-12345"
//npm.example.com/:_password=${enc}
//npm.example.com/:_auth = ${auth}
//npm.example.com/:_authToken=\${NPM_TOKEN}
@scope:registry=https://npm.example.com/
always-auth=true
`);
    const got = npmrcValues(data);
    for (const want of [
      "npm_tY7bK2mQx9LwZ4VnR8sCdJhP3aEuG6oXiFAq",
      "quoted-token-12345",
      enc,
      "s3cr3t-pa55word",
      auth,
      "ci-user:another-s3cret",
      "another-s3cret",
    ]) {
      assert.ok(
        got.includes(want),
        `${want} is missing from ${JSON.stringify(got)}`,
      );
    }
    for (const v of got) {
      assert.ok(
        v !== "${NPM_TOKEN}" &&
          v !== "true" &&
          v !== "https://registry.npmjs.org/",
        `${typeof v === "string" ? v : v.toString("hex")} is not a secret`,
      );
    }
  });

  // Go's strict base64 (padding, no URL alphabet, \r ignored), quotes,
  // comments, Go's white space. Go's values may hold bytes that are not
  // UTF-8, in the file or decoded from base64; the port returns such a value
  // as its bytes, so the raw bytes are redacted in artifacts as in Go.
  for (const [i, c] of goOracle.npmrc.entries()) {
    test(`as the Go build reads .npmrc ${String(i + 1)}`, () => {
      const want = (c.Values ?? []).map((v) => {
        const bytes = fromBase64(v);
        const text = bytes.toString("utf8");
        return Buffer.from(text, "utf8").equals(bytes) ? text : bytes;
      });
      assert.deepEqual(npmrcValues(fromBase64(c.In)), want);
    });
  }
});

// Spec 21 (secrets-and-containment), finding S4: every credential of an
// .npmrc is registered, in a URL under any key and before a trailing note.
// The Go build read only the `_authToken`, `_password` and `_auth` keys and
// registered a value together with its comment.
describe("npmrcValues: URLs, comments and references", () => {
  const read = (text: string): string[] =>
    npmrcValues(text).map((v) =>
      typeof v === "string" ? v : v.toString("hex"),
    );

  test("the password of a URL is registered under registry, a scoped registry, proxy, https-proxy and any other key", () => {
    for (const key of [
      "registry",
      "@acme:registry",
      "proxy",
      "https-proxy",
      "some-other-key",
    ]) {
      const got = read(`${key}=https://ci:sk_prod_4f9a@npm.example.test/\n`);
      assert.ok(got.includes("sk_prod_4f9a"), `${key}: ${JSON.stringify(got)}`);
    }
  });

  test("a URL with a user and no password registers the user, one with a password does not register the user alone", () => {
    assert.deepEqual(
      read("registry=https://sk_prod_5b21c3@npm.example.test/\n"),
      ["sk_prod_5b21c3"],
    );
    const got = read(
      "registry=https://ci-bot:sk_prod_4f9a@npm.example.test/\n",
    );
    assert.ok(got.includes("sk_prod_4f9a"));
    assert.ok(!got.includes("ci-bot"), JSON.stringify(got));
  });

  test("a password with an @ or a percent escape is registered as written and decoded", () => {
    const got = read("registry=https://ci:sk_prod%2F9@x@npm.example.test/p\n");
    assert.ok(got.includes("sk_prod%2F9@x"), JSON.stringify(got));
    assert.ok(got.includes("sk_prod/9@x"), JSON.stringify(got));
  });

  test("a URL without credentials, and one with a reference, register nothing", () => {
    assert.deepEqual(
      read(
        "registry=https://npm.example.test/\nproxy=http://proxy.example.test:3128\n" +
          "https-proxy=https://ci:${NPM_PASSWORD}@npm.example.test/\n" +
          "@acme:registry=https://${NPM_USER}@npm.example.test/\n",
      ),
      [],
    );
  });

  test("a token followed by a note is registered on its own as well as whole", () => {
    const got = read(
      "//npm.example.test/:_authToken=sk_prod_77aa ; ci token\n",
    );
    assert.ok(got.includes("sk_prod_77aa"), JSON.stringify(got));
    assert.ok(got.includes("sk_prod_77aa ; ci token"), JSON.stringify(got));
  });

  test("a first word under 8 bytes is not registered on its own when no note marker cuts it", () => {
    assert.deepEqual(read("_authToken=abc123 def\n"), ["abc123 def"]);
  });

  test("a note after ; or #, with or without white space before it, is cut off the token", () => {
    for (const note of [" ; ci", ";ci", " # ci", "#ci", "\t;ci"]) {
      const got = read(
        `//npm.example.test/:_authToken=sk_prod_abc${note} token\n`,
      );
      assert.ok(
        got.includes("sk_prod_abc"),
        `${JSON.stringify(note)}: ${JSON.stringify(got)}`,
      );
    }
  });

  test("a short token before a note is registered, whatever its length", () => {
    for (const text of ["_authToken=ab12;note", "_authToken=ab12 # note"]) {
      assert.ok(read(`${text}\n`).includes("ab12"), text);
    }
  });

  test("a reference in the note does not hide the token, and a reference as the token hides nothing else", () => {
    assert.ok(
      read("_authToken=sk_prod_abc;${NPM_NOTE}\n").includes("sk_prod_abc"),
    );
    assert.ok(
      read("_authToken=sk_prod_abc #${NPM_NOTE}\n").includes("sk_prod_abc"),
    );
    const got = read("_authToken=${NPM_TOKEN};sk_prod_note\n");
    assert.ok(!got.some((v) => v.includes("${")), JSON.stringify(got));
    assert.deepEqual(read("_authToken=${NPM_TOKEN} # note\n"), []);
  });

  test("a quoted value ends at its closing quote and a ; or # inside it belongs to the value", () => {
    const quoted = read(`_authToken="sk_prod_a;b#c" ; note\n`);
    assert.ok(quoted.includes("sk_prod_a;b#c"), JSON.stringify(quoted));
    assert.ok(!quoted.includes("sk_prod_a"), JSON.stringify(quoted));
    const single = read(`_authToken='sk_prod_77aa' # note\n`);
    assert.ok(single.includes("sk_prod_77aa"), JSON.stringify(single));
  });

  test("an escaped ; does not end the token", () => {
    const got = read("_authToken=sk_prod_a\\;b ; note\n");
    assert.ok(got.includes("sk_prod_a\\;b"), JSON.stringify(got));
  });

  test("a base64 _auth with a note registers the encoded form, the decoded text and the password", () => {
    const enc = b64("ci-bot:sk_prod_9d3e");
    const got = read(`//npm.example.test/:_auth=${enc} # ci login\n`);
    for (const want of [enc, "ci-bot:sk_prod_9d3e", "sk_prod_9d3e"]) {
      assert.ok(
        got.includes(want),
        `${want} is missing from ${JSON.stringify(got)}`,
      );
    }
  });

  test("a reference is no value", () => {
    assert.deepEqual(read("//npm.example.test/:_authToken=${NPM_TOKEN}\n"), []);
    assert.deepEqual(read("//npm.example.test/:_auth=${NPM_AUTH}\n"), []);
  });
});

describe("decodeStdBase64", () => {
  test("accepts what Go's StdEncoding accepts, and nothing more", () => {
    assert.equal(decodeStdBase64("YWJjZA==")?.toString(), "abcd");
    assert.equal(decodeStdBase64("YW\rJj\nZA==")?.toString(), "abcd");
    assert.equal(
      decodeStdBase64("YWJjZB==")?.toString(),
      "abcd",
      "unused bits are not checked",
    );
    assert.equal(decodeStdBase64("")?.length, 0);
    for (const bad of [
      "YWJjZA",
      "YWJjZA=",
      "YWJjZA===",
      "YQ=a",
      "YWJ-",
      "YW Jj",
      "====",
      "Y===",
    ]) {
      assert.equal(decodeStdBase64(bad), null, bad);
    }
  });
});

describe("snapshotNpmrcValues", () => {
  // Go: TestSnapshotNpmrcValuesFindsEveryNpmrcButNotInNodeModules
  test("finds every .npmrc but not in node_modules", (t) => {
    const dir = tempDir(t, "redact-npmrc-");
    const write = (rel: string, content: string) => {
      const p = join(dir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
    };
    write(".npmrc", "//r.example/:_authToken=root-token-value\n");
    write("packages/a/.npmrc", "//r.example/:_authToken=package-token-value\n");
    write(
      "node_modules/x/.npmrc",
      "//r.example/:_authToken=dependency-token-value\n",
    );
    write("elsewhere/.npmrc", "//r.example/:_authToken=linked-token-value\n");
    symlinkSync(
      join(dir, "elsewhere", ".npmrc"),
      join(dir, "packages", ".npmrc"),
    );
    symlinkSync(join(dir, "node_modules"), join(dir, "linked_modules"));

    const got = snapshotNpmrcValues(dir);
    assert.ok(
      got.includes("root-token-value") && got.includes("package-token-value"),
      String(got),
    );
    assert.ok(
      !got.includes("dependency-token-value"),
      "a file in node_modules was read",
    );
    // Go's WalkDir follows no symbolic link: the linked file counts once,
    // from where it is, and the linked node_modules is not entered.
    assert.equal(got.filter((v) => v === "linked-token-value").length, 1);
    assert.deepEqual(snapshotNpmrcValues(join(dir, "missing")), []);
  });
});
