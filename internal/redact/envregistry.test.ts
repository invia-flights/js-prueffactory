import assert from "node:assert/strict";
import { test } from "node:test";

import { EnvRegistry } from "./envregistry.ts";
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
