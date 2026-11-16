// What the oracle tests render of a decoded value, a node and a verdict: the
// dump of the generators (go-oracle-errors.go.txt and go-oracle-values.go.txt
// say how Go renders it), so that a result of the port compares with a
// recorded answer of Go.
import { formatFloatV } from "../gocompat/fmt.ts";
import { compareBytes, trimRight, zeroPad } from "../gocompat/strings.ts";
import {
  AnyMap,
  Decoder,
  GoTime,
  GoUint64,
  type Node,
  unmarshal,
  YAMLError,
  YAMLTypeError,
} from "./yaml.ts";

export interface Result {
  error?: string;
  value?: unknown;
}

// formatRFC3339Nano is Go's Format(time.RFC3339Nano) of a decoded timestamp:
// the nanoseconds without trailing zeros, and Z or a numeric zone with a colon.
function formatRFC3339Nano(t: GoTime): string {
  let zone = "Z";
  if (t.offset !== null) {
    const minutes = Math.floor(Math.abs(t.offset) / 60);
    const sign = t.offset < 0 ? "-" : "+";
    zone = `${sign}${zeroPad(Math.floor(minutes / 60), 2)}:${zeroPad(minutes % 60, 2)}`;
  }
  const fraction =
    t.nanosecond === 0 ? "" : "." + trimRight(zeroPad(t.nanosecond, 9), "0");
  return `${t.date()}T${t.clock()}${fraction}${zone}`;
}

function floatText(x: number): string {
  if (x === Infinity) return "+Inf";
  return formatFloatV(x);
}

function keyLabel(k: unknown): string {
  if (k === null) return "<nil> <nil>";
  if (typeof k === "string") return "string " + k;
  if (typeof k === "boolean") return "bool " + String(k);
  if (typeof k === "bigint") return "int " + k.toString();
  if (typeof k === "number") return "float64 " + formatFloatV(k);
  if (k instanceof GoUint64) return "uint64 " + k.value.toString();
  return "other";
}

// dump renders a decoded value as the generator's dump does.
export function dump(v: unknown): unknown {
  if (v === null) return { null: true };
  if (typeof v === "string") return { str: v };
  if (typeof v === "boolean") return { bool: v };
  if (typeof v === "bigint") return { int: v.toString() };
  if (v instanceof GoUint64) return { uint64: v.value.toString() };
  if (typeof v === "number") return { float: floatText(v) };
  if (v instanceof GoTime) {
    return { time: formatRFC3339Nano(v), sprint: v.string() };
  }
  if (Array.isArray(v)) return { seq: v.map(dump) };
  if (v instanceof AnyMap) {
    const entries = [...v].map(
      ([k, e]) => [keyLabel(k), dump(k), dump(e)] as const,
    );
    entries.sort((a, b) => compareBytes(a[0], b[0]));
    return { gmap: entries.map(([, k, e]) => [k, e]) };
  }
  if (v instanceof Map) {
    const entries = [...(v as Map<string, unknown>)];
    entries.sort((a, b) => compareBytes(a[0], b[0]));
    return { smap: entries.map(([k, e]) => [k, dump(e)]) };
  }
  return { other: typeof v };
}

export function dumpNode(n: Node): unknown {
  const out: Record<string, unknown> = {
    kind: n.kind,
    tag: n.tag,
    style: n.style,
    line: n.line,
    column: n.column,
  };
  if (n.value !== "") out.value = n.value;
  if (n.anchor !== "") out.anchor = n.anchor;
  if (n.alias !== null) out.alias = [n.alias.line, n.alias.column];
  if (n.headComment !== "") out.head = n.headComment;
  if (n.lineComment !== "") out.lineComment = n.lineComment;
  if (n.footComment !== "") out.foot = n.footComment;
  if (n.content.length > 0) out.content = n.content.map(dumpNode);
  return out;
}

export function judgeUnmarshal(data: Uint8Array): Result {
  try {
    return { value: dump(unmarshal(data, { kind: "any" })) };
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLTypeError) {
      return { error: e.message };
    }
    throw e;
  }
}

export function judgeDocuments(data: Uint8Array): Result {
  const docs: unknown[] = [];
  try {
    const dec = new Decoder(data);
    for (let n = dec.decode(); n !== null; n = dec.decode()) {
      docs.push(dumpNode(n));
    }
    return { value: docs };
  } catch (e) {
    if (e instanceof YAMLError) return { error: e.message, value: docs };
    throw e;
  }
}
