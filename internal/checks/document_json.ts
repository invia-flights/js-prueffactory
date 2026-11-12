// The converters between the values yaml.v3 decodes and JSON (spec 15, P1):
// jsonValue turns a decoded YAML value into one encoding/json can write, and
// marshalValue writes such a value as Go's json.Marshal does. Both are loops
// with a stack of their own, so a value nested 50,000 levels deep is no
// danger to the stack of the tool; jsonValue stops at a depth limit on top of
// that, and the Check that asked says which file was too deep.
import { formatNumber, quoteJSONString } from "../gocompat/json.ts";
import { compareBytes } from "../gocompat/strings.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { maxDocumentDepth } from "./document_depth.ts";

type ConvertFrame =
  | {
      kind: "map";
      out: Map<string, unknown>;
      entries: [unknown, unknown][];
      /** formatKeys says that the keys are any YAML value, not strings. */
      formatKeys: boolean;
      i: number;
    }
  | { kind: "array"; out: unknown[]; items: unknown[]; i: number };

/**
 * jsonValue turns what yaml.v3 decodes into something encoding/json can
 * write: mappings with non-string keys get their keys formatted, and values
 * JSON has no type for (timestamps) become strings. A value that nests deeper
 * than limit levels gives undefined: nothing in a decoded document is
 * undefined, so the answer is unambiguous.
 */
export function jsonValue(
  v: unknown,
  limit: number = maxDocumentDepth,
): unknown {
  const stack: ConvertFrame[] = [];
  // open converts a scalar, or makes the empty container for a mapping or a
  // sequence and pushes the frame that fills it.
  const open = (x: unknown): unknown => {
    if (x instanceof Map) {
      const out = new Map<string, unknown>();
      stack.push({
        kind: "map",
        out,
        entries: [...(x as Map<unknown, unknown>)],
        formatKeys: x instanceof yaml.AnyMap,
        i: 0,
      });
      return out;
    }
    if (Array.isArray(x)) {
      const out: unknown[] = [];
      stack.push({ kind: "array", out, items: x as unknown[], i: 0 });
      return out;
    }
    if (
      x === null ||
      typeof x === "boolean" ||
      typeof x === "string" ||
      typeof x === "bigint" ||
      typeof x === "number" ||
      x instanceof yaml.GoUint64
    ) {
      return x;
    }
    return yaml.sprint(x);
  };

  const root = open(v);
  for (;;) {
    if (stack.length > limit) {
      return undefined;
    }
    const f = stack.at(-1);
    if (f === undefined) {
      return root;
    }
    if (f.kind === "array") {
      if (f.i >= f.items.length) {
        stack.pop();
        continue;
      }
      f.out.push(open(f.items[f.i++]));
    } else {
      const entry = f.entries[f.i++];
      if (entry === undefined) {
        stack.pop();
        continue;
      }
      const [k, e] = entry;
      f.out.set(f.formatKeys ? yaml.sprint(k) : (k as string), open(e));
    }
  }
}

interface MarshalFrame {
  items: unknown[];
  keys: string[] | null;
  i: number;
}

/**
 * marshalValue is json.Marshal of what jsonValue returns: keys sorted
 * byte-wise, <, > and & escaped. It returns undefined where Go's Marshal
 * fails: for NaN and the infinities.
 */
export function marshalValue(v: unknown): string | undefined {
  const out: string[] = [];
  const stack: MarshalFrame[] = [];
  // open writes a scalar, or the opening bracket of a container and pushes
  // its frame. It says false for a value that cannot be written.
  const open = (x: unknown): boolean => {
    if (x === null) {
      out.push("null");
    } else if (typeof x === "boolean") {
      out.push(x ? "true" : "false");
    } else if (typeof x === "string") {
      out.push(quoteJSONString(x, true));
    } else if (typeof x === "bigint") {
      out.push(x.toString());
    } else if (x instanceof yaml.GoUint64) {
      out.push(x.value.toString());
    } else if (typeof x === "number") {
      if (!Number.isFinite(x)) {
        return false;
      }
      out.push(formatNumber(x));
    } else if (Array.isArray(x)) {
      out.push("[");
      stack.push({ items: x as unknown[], keys: null, i: 0 });
    } else if (x instanceof Map) {
      const entries = [...(x as Map<string, unknown>)].sort(([a], [b]) =>
        compareBytes(a, b),
      );
      out.push("{");
      stack.push({
        items: entries.map(([, e]) => e),
        keys: entries.map(([k]) => k),
        i: 0,
      });
    } else {
      return false;
    }
    return true;
  };

  if (!open(v)) {
    return undefined;
  }
  for (;;) {
    const f = stack.at(-1);
    if (f === undefined) {
      return out.join("");
    }
    if (f.i >= f.items.length) {
      out.push(f.keys === null ? "]" : "}");
      stack.pop();
      continue;
    }
    const i = f.i++;
    if (i > 0) {
      out.push(",");
    }
    if (f.keys !== null) {
      out.push(quoteJSONString(f.keys[i] ?? "", true), ":");
    }
    if (!open(f.items[i])) {
      return undefined;
    }
  }
}
