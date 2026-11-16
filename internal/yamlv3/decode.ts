// The decoder of gopkg.in/yaml.v3 v3.0.1 (decode.go): it turns a yaml.Node
// tree into a Go value of the type a Schema describes, with yaml.v3's rules
// for duplicate keys, merges, aliases, nulls and type errors.
//
// Values: Go string -> string, bool -> boolean, nil -> null, int -> bigint,
// uint64 -> GoUint64, float64 -> number, time.Time -> GoTime, []T -> array,
// map[string]T -> Map<string, T>, map[interface{}]T -> AnyMap, a struct ->
// a record keyed by its yaml names, a pointer -> the value or null.
//
// Copyright (c) 2011-2019 Canonical Ltd
// Apache License 2.0, see LICENSE in this folder.
import { formatFloatV, quote } from "../gocompat/fmt.ts";
import { compareBytes, utf8Bytes } from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import { GoTime } from "./gotime.ts";
import {
  binaryTag,
  GoUint64,
  mapTag,
  mergeTag,
  nullTag,
  resolve,
  ResolveError,
  type Resolved,
  seqTag,
  shortTag,
  strTag,
} from "./resolve.ts";
import {
  AliasNode,
  DocumentNode,
  failf,
  indicatedString,
  MappingNode,
  type Node,
  ScalarNode,
  SequenceNode,
  shortTagOf,
} from "./node.ts";

export { GoUint64 };

// AnyMap is a map[interface{}]interface{}: a mapping whose keys are not all
// strings.
//
// A key is one of the Go types nil, bool, int, uint64, float64, string or
// time.Time. Two keys are the same key when Go's map says so: the integers
// (bigint) and the uint64 values (GoUint64, one object per value in a
// Decoder) by value, the floats by ==, which makes 0.0 and -0.0 one key. A
// JavaScript Map treats them alike but stores -0 as 0, and Go keeps the key
// that was stored last, with its sign, so the map remembers the sign.
export class AnyMap extends Map<unknown, unknown> {
  private zeroIsNegative = false;

  override set(key: unknown, value: unknown): this {
    if (key === 0) this.zeroIsNegative = Object.is(key, -0);
    return super.set(key, value);
  }

  private signed(key: unknown): unknown {
    return key === 0 && this.zeroIsNegative ? -0 : key;
  }

  override *entries(): MapIterator<[unknown, unknown]> {
    for (const [k, v] of super.entries()) yield [this.signed(k), v];
  }

  override *keys(): MapIterator<unknown> {
    for (const k of super.keys()) yield this.signed(k);
  }

  override [Symbol.iterator](): MapIterator<[unknown, unknown]> {
    return this.entries();
  }

  override forEach(
    callback: (
      value: unknown,
      key: unknown,
      map: Map<unknown, unknown>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [k, v] of this.entries()) {
      callback.call(thisArg, v, k, this);
    }
  }
}

export interface Field {
  // The yaml name: the struct tag, or the lower-cased field name.
  readonly name: string;
  readonly schema: Schema;
}

// Schema describes the Go type a value is decoded into. type is the Go type
// as reflect.Type.String prints it, for the texts of type errors.
export type Schema =
  | { readonly kind: "any" }
  | { readonly kind: "string" }
  | { readonly kind: "bool" }
  | { readonly kind: "node" }
  | { readonly kind: "pointer"; readonly type: string; readonly elem: Schema }
  | {
      readonly kind: "map";
      readonly type: string;
      readonly key: Schema;
      readonly elem: Schema;
    }
  | { readonly kind: "slice"; readonly type: string; readonly elem: Schema }
  | {
      readonly kind: "struct";
      readonly type: string;
      readonly fields: readonly Field[];
    };

export type Value = unknown;

export const anySchema: Schema = { kind: "any" };
export const stringSchema: Schema = { kind: "string" };

const stringMapSchema: Schema = {
  kind: "map",
  type: "map[string]interface {}",
  key: stringSchema,
  elem: anySchema,
};
const generalMapSchema: Schema = {
  kind: "map",
  type: "map[interface {}]interface {}",
  key: anySchema,
  elem: anySchema,
};

function typeName(schema: Schema): string {
  switch (schema.kind) {
    case "any":
      return "interface {}";
    case "string":
      return "string";
    case "bool":
      return "bool";
    case "node":
      return "yaml.Node";
    default:
      return schema.type;
  }
}

const aliasRatioRangeLow = 400000;
const aliasRatioRangeHigh = 4000000;
const aliasRatioRange = aliasRatioRangeHigh - aliasRatioRangeLow;

function allowedAliasRatio(decodeCount: number): number {
  if (decodeCount <= aliasRatioRangeLow) return 0.99;
  if (decodeCount >= aliasRatioRangeHigh) return 0.1;
  return 0.99 - 0.89 * ((decodeCount - aliasRatioRangeLow) / aliasRatioRange);
}

function isMerge(n: Node): boolean {
  return (
    n.kind === ScalarNode &&
    n.value === "<<" &&
    (n.tag === "" || n.tag === "!" || shortTag(n.tag) === mergeTag)
  );
}

function isStringMap(n: Node): boolean {
  if (n.kind !== MappingNode) return false;
  for (let i = 0; i < n.content.length; i += 2) {
    const k = n.content[i];
    if (!k) continue;
    const t = shortTagOf(k);
    if (t !== strTag && t !== mergeTag) return false;
  }
  return true;
}

// decodeBase64 is base64.StdEncoding.DecodeString, which skips \r and \n.
function decodeBase64(s: string): string | null {
  const t = s.replace(/[\r\n]/g, "");
  if (
    t.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(t)
  ) {
    return null;
  }
  return goString(Buffer.from(t, "base64"));
}

type Result = [Value, boolean];
// A Request asks the decode loop to decode a node into a schema from a value.
type Request = [Node, Schema, Value];
type Step = Generator<Request, Result, Result>;

// The lists of messages of one document are capped. Go has no cap and adds
// one message per pair of equal keys, which is quadratic in the keys of a
// mapping (spec 15, N1 and N2); here a later occurrence of a key is reported
// once, against the first one.
export const maxDuplicateKeyMessages = 10;
export const maxErrorMessages = 100;

export class Decoder {
  // terrors holds the messages kept, at most maxErrorMessages.
  readonly terrors: string[] = [];
  private moreErrors = 0;
  private duplicateKeyMessages = 0;
  private moreDuplicateKeys = 0;
  private readonly aliases = new Set<Node>();
  private readonly uint64s = new Map<bigint, GoUint64>();
  private decodeCount = 0;
  private aliasCount = 0;
  private aliasDepth = 0;
  private mergedFields: Map<unknown, boolean> | null = null;
  readonly uniqueKeys: boolean = true;

  zero(schema: Schema): Value {
    switch (schema.kind) {
      case "string":
        return "";
      case "bool":
        return false;
      case "struct": {
        const out: Record<string, Value> = {};
        for (const f of schema.fields) out[f.name] = this.zero(f.schema);
        return out;
      }
      default:
        return null;
    }
  }

  private terror(n: Node, tag0: string, schema: Schema): void {
    const tag = n.tag !== "" ? n.tag : tag0;
    // yaml.v3 keeps the text of a scalar that is tagged !!map or !!seq as it
    // is, with no space and no backticks in front of it: "!!mapfoo".
    let value = n.value;
    if (tag !== seqTag && tag !== mapTag) {
      const b = utf8Bytes(n.value);
      value =
        b.length > 10
          ? " `" + goString(b.subarray(0, 7)) + "...`"
          : " `" + n.value + "`";
    }
    this.addError(
      `line ${String(n.line)}: cannot unmarshal ${shortTag(tag)}${value} into ${typeName(schema)}`,
    );
  }

  private addError(message: string): void {
    if (this.terrors.length < maxErrorMessages) this.terrors.push(message);
    else this.moreErrors++;
  }

  // addDuplicateKey keeps a message of a duplicate key while the list has
  // room and fewer than maxDuplicateKeyMessages of them are kept; every other
  // one is counted as a duplicate key left out, never as another error.
  private addDuplicateKey(message: string): void {
    if (
      this.duplicateKeyMessages < maxDuplicateKeyMessages &&
      this.terrors.length < maxErrorMessages
    ) {
      this.duplicateKeyMessages++;
      this.addError(message);
    } else {
      this.moreDuplicateKeys++;
    }
  }

  // errors is the list of type errors of the document: the messages kept,
  // then a line that counts the duplicate keys and one that counts the other
  // errors left out.
  errors(): string[] {
    const out = [...this.terrors];
    if (this.moreDuplicateKeys > 0) {
      out.push(`and ${String(this.moreDuplicateKeys)} more duplicate keys`);
    }
    if (this.moreErrors > 0) {
      out.push(`and ${String(this.moreErrors)} more errors`);
    }
    return out;
  }

  // unmarshal decodes n into a value of schema, starting from cur. Go
  // recurses once per nesting level; the steps here are generators that ask
  // this loop for each child, so the JavaScript stack stays flat.
  unmarshal(n: Node, schema: Schema, cur: Value): Result {
    const stack: Step[] = [this.step(n, schema, cur)];
    let input: Result = [cur, false];
    for (;;) {
      const top = stack.at(-1);
      if (!top) return input;
      const r = top.next(input);
      if (r.done) {
        stack.pop();
        input = r.value;
      } else {
        const [cn, cs, cc] = r.value;
        stack.push(this.step(cn, cs, cc));
      }
    }
  }

  private *step(n: Node, schema: Schema, cur: Value): Step {
    this.decodeCount++;
    if (this.aliasDepth > 0) this.aliasCount++;
    if (
      this.aliasCount > 100 &&
      this.decodeCount > 1000 &&
      this.aliasCount / this.decodeCount > allowedAliasRatio(this.decodeCount)
    ) {
      failf("document contains excessive aliasing");
    }
    if (schema.kind === "node") return [n, true];
    if (n.kind === DocumentNode) return yield* this.document(n, schema, cur);
    if (n.kind === AliasNode) return yield* this.alias(n, schema, cur);
    return yield* this.prepared(n, schema, cur);
  }

  // prepared follows pointers (allocating them) unless the node is null,
  // then decodes by node kind.
  private *prepared(n: Node, schema0: Schema, cur0: Value): Step {
    let schema = schema0;
    let cur = cur0;
    while (schema.kind === "pointer" && shortTagOf(n) !== nullTag) {
      cur = cur ?? this.zero(schema.elem);
      schema = schema.elem;
    }
    switch (n.kind) {
      case ScalarNode:
        return this.scalar(n, schema, cur);
      case MappingNode:
        return yield* this.mapping(n, schema, cur);
      case SequenceNode:
        return yield* this.sequence(n, schema, cur);
      default:
        return failf(`cannot decode node with unknown kind ${String(n.kind)}`);
    }
  }

  private *document(n: Node, schema: Schema, cur: Value): Step {
    const only = n.content.length === 1 ? n.content[0] : undefined;
    if (only) {
      const [v] = yield [only, schema, cur];
      return [v, true];
    }
    return [cur, false];
  }

  private *alias(n: Node, schema: Schema, cur: Value): Step {
    if (this.aliases.has(n)) {
      failf(`anchor '${n.value}' value contains itself`);
    }
    this.aliases.add(n);
    this.aliasDepth++;
    const target = n.alias;
    if (!target) throw new Error("yaml: alias without a target");
    const r = yield [target, schema, cur];
    this.aliasDepth--;
    this.aliases.delete(n);
    return r;
  }

  private null(schema: Schema, cur: Value): Result {
    switch (schema.kind) {
      case "any":
      case "pointer":
      case "map":
      case "slice":
        return [null, true];
      default:
        return [cur, false];
    }
  }

  // uint64 returns the one GoUint64 of a value: map keys are compared by
  // identity, and two spellings of one uint64 are one key in Go. The table
  // holds one entry per distinct value of the document.
  private uint64(v: GoUint64): GoUint64 {
    const known = this.uint64s.get(v.value);
    if (known) return known;
    this.uint64s.set(v.value, v);
    return v;
  }

  private scalar(n: Node, schema: Schema, cur: Value): Result {
    let tag: string;
    let resolved: Resolved;
    if (indicatedString(n)) {
      tag = strTag;
      resolved = n.value;
    } else {
      try {
        [tag, resolved] = resolve(n.tag, n.value);
      } catch (e) {
        if (e instanceof ResolveError) failf(e.message);
        throw e;
      }
      if (tag === binaryTag) {
        const data = decodeBase64(resolved as string);
        if (data === null) failf("!!binary value contains invalid base64 data");
        resolved = data;
      }
    }
    if (resolved === null) return this.null(schema, cur);
    if (resolved instanceof GoUint64) resolved = this.uint64(resolved);
    switch (schema.kind) {
      case "string":
        if (typeof resolved === "string") return [resolved, true];
        return [n.value, true];
      case "any":
        return [resolved, true];
      case "bool":
        if (typeof resolved === "boolean") return [resolved, true];
        if (typeof resolved === "string") {
          if (
            ["y", "Y", "yes", "Yes", "YES", "on", "On", "ON"].includes(resolved)
          ) {
            return [true, true];
          }
          if (
            ["n", "N", "no", "No", "NO", "off", "Off", "OFF"].includes(resolved)
          ) {
            return [false, true];
          }
        }
        break;
      default:
        break;
    }
    this.terror(n, tag, schema);
    return [cur, false];
  }

  private *sequence(n: Node, schema: Schema, cur: Value): Step {
    let elem: Schema;
    switch (schema.kind) {
      case "slice":
        elem = schema.elem;
        break;
      case "any":
        elem = anySchema;
        break;
      default:
        this.terror(n, seqTag, schema);
        return [cur, false];
    }
    const out: Value[] = [];
    for (const item of n.content) {
      const [v, ok] = yield [item, elem, this.zero(elem)];
      if (ok) out.push(v);
    }
    return [out, true];
  }

  // findDuplicateKeys reports every key of the mapping n that an earlier key
  // of the same kind and value repeats, in one pass. The messages come in
  // the order of the keys' first lines, a later line after an earlier one,
  // which is the order of Go's pairwise loop for a key that occurs twice.
  private findDuplicateKeys(n: Node): boolean {
    // The map's order is the order of first insertion: the first lines.
    const seen = new Map<string, [Node, Node[]]>();
    for (let i = 0; i < n.content.length; i += 2) {
      const k = n.content[i];
      if (!k) continue;
      const id = `${String(k.kind)}:${k.value}`;
      const group = seen.get(id);
      if (group) group[1].push(k);
      else seen.set(id, [k, []]);
    }
    let found = false;
    for (const [firstKey, later] of seen.values()) {
      for (const k of later) {
        found = true;
        this.addDuplicateKey(
          `line ${String(k.line)}: mapping key ${quote(k.value)} already defined at line ${String(firstKey.line)}`,
        );
      }
    }
    return found;
  }

  private *mapping(n: Node, schema0: Schema, cur0: Value): Step {
    const l = n.content.length;
    if (this.uniqueKeys) {
      if (this.findDuplicateKeys(n)) return [cur0, false];
    }
    let schema = schema0;
    let cur = cur0;
    let mapIsNew = false;
    switch (schema.kind) {
      case "struct":
        return yield* this.mappingStruct(n, schema, cur);
      case "map":
        if (cur === null) {
          cur = schema.key.kind === "any" ? new AnyMap() : new Map();
          mapIsNew = true;
        }
        break;
      case "any":
        if (isStringMap(n)) {
          schema = stringMapSchema;
          cur = new Map<string, Value>();
        } else {
          schema = generalMapSchema;
          cur = new AnyMap();
        }
        break;
      default:
        this.terror(n, mapTag, schema);
        return [cur, false];
    }
    const mapSchema = schema as Extract<Schema, { kind: "map" }>;
    const out = cur as Map<unknown, Value>;
    const key = mapSchema.key;
    const elem = mapSchema.elem;

    const mergedFields = this.mergedFields;
    this.mergedFields = null;
    let mergeNode: Node | null = null;

    for (let i = 0; i < l; i += 2) {
      const kn = n.content[i];
      const vn = n.content[i + 1];
      if (!kn || !vn) continue;
      if (isMerge(kn)) {
        mergeNode = vn;
        continue;
      }
      const [k, ok] = yield [kn, key, this.zero(key)];
      if (!ok) continue;
      if (mergedFields !== null) {
        if (mergedFields.has(k)) continue;
        mergedFields.set(k, true);
      }
      if (k instanceof Map || Array.isArray(k)) {
        failf(`invalid map key: ${goSyntax(k)}`);
      }
      const [e, eok] = yield [vn, elem, this.zero(elem)];
      if (eok || (shortTagOf(vn) === nullTag && (mapIsNew || !out.has(k)))) {
        out.set(k, e);
      }
    }

    this.mergedFields = mergedFields;
    if (mergeNode !== null) yield* this.merge(n, mergeNode, schema, out);
    return [out, true];
  }

  private *mappingStruct(
    n: Node,
    schema: Extract<Schema, { kind: "struct" }>,
    cur: Value,
  ): Step {
    const rec = cur as Record<string, Value>;
    const mergedFields = this.mergedFields;
    this.mergedFields = null;
    let mergeNode: Node | null = null;
    const done = new Set<string>();
    for (let i = 0; i < n.content.length; i += 2) {
      const ni = n.content[i];
      const vi = n.content[i + 1];
      if (!ni || !vi) continue;
      if (isMerge(ni)) {
        mergeNode = vi;
        continue;
      }
      const [nameValue, ok] = yield [ni, stringSchema, ""];
      if (!ok) continue;
      const name = nameValue as string;
      if (mergedFields !== null) {
        if (mergedFields.has(name)) continue;
        mergedFields.set(name, true);
      }
      const field = schema.fields.find((f) => f.name === name);
      if (field) {
        if (this.uniqueKeys) {
          if (done.has(name)) {
            this.addError(
              `line ${String(ni.line)}: field ${name} already set in type ${schema.type}`,
            );
            continue;
          }
          done.add(name);
        }
        rec[name] = (yield [vi, field.schema, rec[name]])[0];
      }
    }
    this.mergedFields = mergedFields;
    if (mergeNode !== null) yield* this.merge(n, mergeNode, schema, rec);
    return [rec, true];
  }

  private *merge(
    parent: Node,
    merge: Node,
    schema: Schema,
    out: Value,
  ): Generator<Request, void, Result> {
    const mergedFields = this.mergedFields;
    if (mergedFields === null) {
      this.mergedFields = new Map();
      for (let i = 0; i < parent.content.length; i += 2) {
        const kn = parent.content[i];
        if (!kn) continue;
        const [k, ok] = yield [kn, anySchema, null];
        if (ok) this.mergedFields.set(k, true);
      }
    }
    const wantMap = () =>
      failf("map merge requires map or sequence of maps as the value");
    switch (merge.kind) {
      case MappingNode:
        yield [merge, schema, out];
        break;
      case AliasNode:
        if (merge.alias && merge.alias.kind !== MappingNode) wantMap();
        yield [merge, schema, out];
        break;
      case SequenceNode:
        for (const ni of merge.content) {
          if (ni.kind === AliasNode) {
            if (ni.alias && ni.alias.kind !== MappingNode) wantMap();
          } else if (ni.kind !== MappingNode) {
            wantMap();
          }
          yield [ni, schema, out];
        }
        break;
      default:
        wantMap();
    }
    this.mergedFields = mergedFields;
  }
}

// The two printers below render a decoded value for a message. A mapping or
// a sequence of a project's file can nest thousands of levels, so they stop
// at 20 levels and at 200 bytes: what they print then ends in "...". A part
// is the text printed so far and whether the printer stopped inside it. A
// scalar prints in full, whatever its length.
const maxPrintedDepth = 20;
const maxPrintedBytes = 200;

interface Part {
  text: string;
  cut: boolean;
}

function isContainer(v: Value): boolean {
  return Array.isArray(v) || v instanceof Map;
}

function scalarPart(text: string): Part {
  return { text, cut: false };
}

// joined puts the printed parts between open and close, stopping at the first
// part that was cut and as soon as the text outgrows what a printer shows.
function joined(
  open: string,
  parts: Iterable<Part>,
  separator: string,
  close: string,
): Part {
  let text = open;
  let first = true;
  for (const p of parts) {
    if (!first) text += separator;
    first = false;
    text += p.text;
    if (p.cut || text.length > maxPrintedBytes) return { text, cut: true };
  }
  return { text: text + close, cut: false };
}

// printed is the text a printer returns: the part as it is when it is whole
// and short, otherwise its first 200 bytes and "...".
function printed(p: Part): string {
  if (!p.cut && Buffer.byteLength(p.text) <= maxPrintedBytes) return p.text;
  let out = "";
  let bytes = 0;
  for (const ch of p.text) {
    bytes += Buffer.byteLength(ch);
    if (bytes > maxPrintedBytes) break;
    out += ch;
  }
  return out + "...";
}

// sprint is fmt.Sprint of a decoded value (%v), cut at 20 levels and 200
// bytes when the value is a mapping or a sequence.
export function sprint(v: Value): string {
  const p = sprintPart(v, 0);
  return isContainer(v) ? printed(p) : p.text;
}

function sprintPart(v: Value, depth: number): Part {
  if (v === null || v === undefined) return scalarPart("<nil>");
  if (typeof v === "string") return scalarPart(v);
  if (typeof v === "boolean") return scalarPart(v ? "true" : "false");
  if (typeof v === "bigint") return scalarPart(v.toString());
  if (typeof v === "number") return scalarPart(formatFloatV(v));
  if (v instanceof GoUint64) return scalarPart(v.value.toString());
  if (v instanceof GoTime) return scalarPart(v.string());
  if (Array.isArray(v)) {
    if (depth >= maxPrintedDepth) return { text: "", cut: true };
    return joined(
      "[",
      v.map((e) => sprintPart(e, depth + 1)),
      " ",
      "]",
    );
  }
  if (v instanceof Map) {
    if (depth >= maxPrintedDepth) return { text: "", cut: true };
    const entries = [...(v as Map<unknown, unknown>)].map(
      ([k, e]) => [sprintPart(k, depth + 1), sprintPart(e, depth + 1)] as const,
    );
    entries.sort((a, b) => compareBytes(a[0].text, b[0].text));
    return joined(
      "map[",
      entries.map(([k, e]) => ({
        text: `${k.text}:${e.text}`,
        cut: k.cut || e.cut,
      })),
      " ",
      "]",
    );
  }
  throw new Error("yaml: sprint of an unknown value");
}

const monthNames = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// keyRank is the position of a key's kind in the order of compareKeys.
function keyRank(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "boolean") return 1;
  if (typeof v === "bigint") return 2;
  if (v instanceof GoUint64) return 3;
  if (typeof v === "number") return 4;
  if (typeof v === "string") return 5;
  if (v instanceof GoTime) return 6;
  return 7;
}

// compareKeys orders two map keys: first by kind (nil, bool, int, uint64,
// float64, string, time, anything else), then within a kind as fmt prints a
// map (internal/fmtsort): strings by bytes, numbers by value with NaN before
// every number, false before true. Two keys of one kind that nothing in this
// tells apart (two times) return 0, and the caller breaks that tie with the
// text. Kind, then value, then text is a total order, so the text of a map
// does not depend on the order in which its keys were inserted. Go orders keys
// of different kinds by the address of their types, which no one can
// reproduce: the order of the kinds is the port's own, and no oracle case
// pins it.
function compareKeys(a: unknown, b: unknown): number {
  const kinds = keyRank(a) - keyRank(b);
  if (kinds !== 0) return kinds;
  if (typeof a === "string" && typeof b === "string") {
    return compareBytes(a, b);
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (a instanceof GoUint64 && b instanceof GoUint64) {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : -1;
    if (Number.isNaN(b)) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? 0 : a ? 1 : -1;
  }
  return 0;
}

// goSyntax is fmt's %#v of a decoded value, as yaml.v3 prints an invalid
// map key, cut at 20 levels and 200 bytes when the value is a mapping or a
// sequence.
export function goSyntax(v: Value, inInterface = false): string {
  const p = goSyntaxPart(v, inInterface, 0);
  return isContainer(v) ? printed(p) : p.text;
}

function goSyntaxPart(v: Value, inInterface: boolean, depth: number): Part {
  if (v === null || v === undefined) {
    return scalarPart(inInterface ? "interface {}(nil)" : "<nil>");
  }
  if (typeof v === "string") return scalarPart(quote(v));
  if (typeof v === "boolean") return scalarPart(v ? "true" : "false");
  if (typeof v === "bigint") return scalarPart(v.toString());
  if (typeof v === "number") return scalarPart(formatFloatV(v));
  if (v instanceof GoUint64) return scalarPart("0x" + v.value.toString(16));
  if (v instanceof GoTime) {
    const loc = v.offset === null ? "time.UTC" : 'time.Location("")';
    return scalarPart(
      `time.Date(${String(v.year)}, time.${monthNames[v.month - 1] ?? ""}, ${String(v.day)}, ${String(v.hour)}, ${String(v.minute)}, ${String(v.second)}, ${String(v.nanosecond)}, ${loc})`,
    );
  }
  if (Array.isArray(v)) {
    if (depth >= maxPrintedDepth) return { text: "", cut: true };
    return joined(
      "[]interface {}{",
      v.map((e) => goSyntaxPart(e, true, depth + 1)),
      ", ",
      "}",
    );
  }
  if (v instanceof Map) {
    if (depth >= maxPrintedDepth) return { text: "", cut: true };
    const general = v instanceof AnyMap;
    const entries = [...(v as Map<unknown, unknown>)].map(
      ([k, e]) =>
        [
          goSyntaxPart(k, general, depth + 1),
          goSyntaxPart(e, true, depth + 1),
          k,
        ] as const,
    );
    entries.sort(
      (a, b) => compareKeys(a[2], b[2]) || compareBytes(a[0].text, b[0].text),
    );
    const type = general
      ? "map[interface {}]interface {}"
      : "map[string]interface {}";
    return joined(
      type + "{",
      entries.map(([k, e]) => ({
        text: `${k.text}:${e.text}`,
        cut: k.cut || e.cut,
      })),
      ", ",
      "}",
    );
  }
  throw new Error("yaml: goSyntax of an unknown value");
}
