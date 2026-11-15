import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  isReasonCode,
  reasonCodeMeanings,
  reasonCodes,
} from "./reason_codes.ts";

const root = join(import.meta.dirname, "..", "..");

test("the reason codes are lower-case snake_case words, once each, in order", () => {
  for (const code of reasonCodes) {
    assert.match(code, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, code);
  }
  assert.equal(new Set(reasonCodes).size, reasonCodes.length, "a duplicate");
  assert.deepEqual([...reasonCodes], [...reasonCodes].sort());
});

test("every code has one sentence of meaning", () => {
  for (const code of reasonCodes) {
    const meaning: string = reasonCodeMeanings[code];
    assert.match(meaning, /^[A-Za-z`][^\n]*\.$/, `${code}: ${meaning}`);
    assert.ok(!meaning.includes("  "), `${code} has a double space`);
    // One sentence: the only full stops inside are in a number or a name.
    assert.doesNotMatch(
      meaning.replaceAll(/\d[.,]\d|\.[a-z]/g, ""),
      /\. [A-Z]/,
      `${code} says more than one sentence`,
    );
  }
});

test("the codes the engine assigns without a Check are on the list", () => {
  for (const code of [
    "deselected",
    "deselected_by_fast",
    "not_applicable",
    "prerequisite_failed_project",
    "prerequisite_failed_run",
    "prerequisite_not_run",
  ]) {
    assert.ok(isReasonCode(code), code);
  }
});

test("the codes of the compose Limitations are in the list", () => {
  for (const code of [
    "compose_file_unreadable",
    "compose_files_not_used",
    "compose_keys_not_followed",
  ]) {
    assert.ok(isReasonCode(code), code);
  }
});

test("isReasonCode says no to a word that is not a code", () => {
  for (const word of ["", "made_up_code", "toString", "__proto__"]) {
    assert.equal(isReasonCode(word), false, word);
  }
});

type SchemaNode = Record<string, unknown>;

/** reasonCodeFields finds every `reason_code` property of the schema, with its pointer. */
function reasonCodeFields(
  node: unknown,
  at = "",
  out: [string, unknown][] = [],
): [string, unknown][] {
  if (Array.isArray(node)) {
    node.forEach((n, i) => reasonCodeFields(n, `${at}/${String(i)}`, out));
  } else if (typeof node === "object" && node !== null) {
    for (const [k, v] of Object.entries(node as SchemaNode)) {
      if (k === "properties" && typeof v === "object" && v !== null) {
        const props = v as SchemaNode;
        if ("reason_code" in props) {
          out.push([`${at}/properties/reason_code`, props.reason_code]);
        }
      }
      reasonCodeFields(v, `${at}/${k}`, out);
    }
  }
  return out;
}

const schema = JSON.parse(
  readFileSync(join(root, "internal", "schema", "report.schema.json"), "utf8"),
) as { $defs: { reason_code: { enum: string[] } } };

test("the schema's enum of reason codes is the list", () => {
  assert.deepEqual(schema.$defs.reason_code.enum, [...reasonCodes]);
});

test("every reason_code field of the schema is an enum of the list", () => {
  const all = reasonCodeFields(schema);
  // The conditions of an execution (`allOf`, spec 22 ticket 03) narrow the
  // field to the codes of one state; the next test holds them to the list.
  const fields = all.filter(([at]) => !at.includes("/allOf/"));
  // Limitations and executions.
  assert.equal(fields.length, 2, JSON.stringify(fields.map(([at]) => at)));
  const ref = { $ref: "#/$defs/reason_code" };
  for (const [at, def] of fields) {
    const ok =
      JSON.stringify(def) === JSON.stringify(ref) ||
      JSON.stringify(def) ===
        JSON.stringify({ anyOf: [ref, { type: "null" }] });
    assert.ok(ok, `${at} is ${JSON.stringify(def)}`);
  }
});

test("a condition of the schema that narrows reason_code names only codes of the list", () => {
  const narrowed = reasonCodeFields(schema).filter(([at]) =>
    at.includes("/allOf/"),
  );
  assert.ok(narrowed.length > 0, "the schema has no condition on reason_code");
  for (const [at, def] of narrowed) {
    const node = def as { $ref?: string; const?: string; enum?: string[] };
    const names =
      node.$ref !== undefined
        ? []
        : node.const !== undefined
          ? [node.const]
          : (node.enum ?? []);
    assert.ok(
      node.$ref === "#/$defs/reason_code" || names.length > 0,
      `${at} is ${JSON.stringify(def)}`,
    );
    for (const code of names) {
      assert.ok(isReasonCode(code), `${at} names ${code}`);
    }
  }
});

/** readmeRows reads the table of the section "Reason codes" of the README. */
function readmeRows(): [string, string][] {
  const text = readFileSync(join(root, "README.md"), "utf8");
  const start = text.indexOf("\n### Reason codes\n");
  assert.ok(start >= 0, 'the README has no section "Reason codes"');
  const rest = text.slice(start + 1);
  const end = rest.indexOf("\n#", 4);
  const section = end < 0 ? rest : rest.slice(0, end);
  const rows: [string, string][] = [];
  for (const line of section.split("\n")) {
    const m = /^\| `([a-z0-9_]+)` \| (.*) \|$/.exec(line);
    if (m !== null) rows.push([m[1] ?? "", m[2] ?? ""]);
  }
  return rows;
}

test("the README's table of reason codes is the list, with the same sentences", () => {
  const rows = readmeRows();
  assert.deepEqual(
    rows.map(([code]) => code),
    [...reasonCodes],
  );
  for (const [code, meaning] of rows) {
    assert.equal(meaning, reasonCodeMeanings[code as never], code);
  }
});
