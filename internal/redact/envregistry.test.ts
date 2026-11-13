import assert from "node:assert/strict";
import { test } from "node:test";

import { EnvRegistry, MaxEnvNames, ShortSecretSource } from "./envregistry.ts";
import { newRedactor } from "./redact.ts";

// The cap on text-only values (spec 21, finding S8).

// secretEnv makes n variables whose names suggest a secret, with distinct
// invented values.
function secretEnv(prefix: string, n: number): Map<string, string> {
  const env = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    env.set(`${prefix}_TOKEN_${String(i)}`, `val_${prefix}_${String(i)}_end`);
  }
  return env;
}

test("the value after the first 10,000 text-only values stays readable and is counted", () => {
  const redactor = newRedactor();
  const registry = new EnvRegistry(redactor);
  registry.take(".env", secretEnv("A", 10_000));
  assert.equal(registry.cappedValues, 0);
  assert.deepEqual(registry.left, []);

  registry.take(".env.production", new Map([["LAST_TOKEN", "val_last_one_x"]]));

  assert.equal(registry.cappedValues, 1);
  assert.deepEqual(registry.left, ["LAST_TOKEN"]);
  const [text] = redactor.string(
    "a val_A_9999_end b val_last_one_x c val_A_0_end",
  );
  assert.equal(text, "a [REDACTED] b val_last_one_x c [REDACTED]");
});

test("a variable name is cut to 256 characters without splitting a character", () => {
  const registry = new EnvRegistry(newRedactor());
  const emoji = "\u{1F600}";
  registry.take(
    ".env",
    new Map([
      // The 256th character is an emoji of two UTF-16 units: it stays whole.
      ["G".repeat(255) + emoji + "tail", "hello"],
      // A plain letters name is cut at 256.
      ["H".repeat(300), "hello"],
      [emoji.repeat(400), "hello"],
    ]),
  );

  assert.deepEqual(registry.left, [
    "G".repeat(255) + emoji,
    "H".repeat(256),
    emoji.repeat(256),
  ]);
  for (const name of registry.left) {
    assert.ok(name.isWellFormed(), name);
  }
});

test("a value that is already registered is no new value for the cap", () => {
  const registry = new EnvRegistry(newRedactor());
  registry.take(".env", secretEnv("A", 10_000));
  registry.take("other.env", new Map([["COPY_TOKEN", "val_A_5_end"]]));
  assert.equal(registry.cappedValues, 0);
  assert.deepEqual(registry.left, []);
});

test("a value that the rule leaves readable is no value for the cap", () => {
  const registry = new EnvRegistry(newRedactor());
  registry.take(".env", secretEnv("A", 10_000));
  registry.take("other.env", new Map([["GREETING", "hello"]]));
  assert.equal(registry.cappedValues, 0);
  assert.deepEqual(registry.left, ["GREETING"]);
});

test("a name that is a secret in one file and a placeholder in another is not left readable", () => {
  const registry = new EnvRegistry(newRedactor());
  registry.take(".env.example", new Map([["DB_PASSWORD", "changeme"]]));
  assert.deepEqual(registry.left, ["DB_PASSWORD"]);
  registry.take(
    ".env.production",
    new Map([["DB_PASSWORD", "sk_prod_1d2e3f4a"]]),
  );
  assert.deepEqual(registry.left, []);
});

// Names left readable (spec 21, finding S9 and the follow-up on unbounded names).

test("the names of a hostile env file are kept up to a cap and the rest is counted", () => {
  const registry = new EnvRegistry(newRedactor());
  const env = new Map<string, string>();
  for (let i = 0; i < MaxEnvNames + 5; i++) {
    env.set(`PLAIN_${String(i)}`, "hello");
  }
  env.set("L".repeat(100_000), "hello");
  registry.take(".env", env);
  assert.equal(registry.left.length, MaxEnvNames);
  assert.equal(registry.unlistedNames, 6);
  assert.ok(registry.left.every((n) => n.length <= 256));
});

test("a short value made of letters is replaced as a whole word and its variable is listed as such", () => {
  const redactor = newRedactor();
  const registry = new EnvRegistry(redactor);
  registry.take(
    ".env",
    new Map([
      ["ADMIN_PASSWORD", "admin"],
      ["DB_TOKEN", "tok3n!x"],
      ["API_TOKEN", "sk_prod_1d2e3f4a"],
    ]),
  );
  assert.deepEqual(registry.wholeWord, ["ADMIN_PASSWORD"]);
  assert.deepEqual(registry.left, ["ADMIN_PASSWORD"]);
  assert.deepEqual(redactor.string("administrator admin tok3n!xy"), [
    "administrator [REDACTED] [REDACTED]y",
    2,
  ]);
});

test("the password of a URL that is too short to register is counted and never replaced", () => {
  const redactor = newRedactor();
  const registry = new EnvRegistry(redactor);
  registry.take(
    ".env",
    new Map([["DATABASE_URL", "postgres://app:pw1@db.example.test/app"]]),
  );
  assert.deepEqual(redactor.shortSecrets(), [
    { source: ShortSecretSource, count: 1 },
  ]);
  assert.equal(redactor.string("login pw1")[0], "login pw1");
  assert.equal(
    redactor.string("postgres://app:pw1@db.example.test/app")[0],
    "[REDACTED]",
  );
});
