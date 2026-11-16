// The values of a YAML file as JSON text, so that schema.drift compares a
// committed and a generated YAML file as parsed values, with the one
// comparison it already has for JSON (spec 19, ticket 21, finding P15).
// Key order, quoting style, comments, flow or block style and the way an
// alias or an anchor is written are not part of a value; a changed value, a
// changed type (the number 1 and the text "1"), a changed order of a list
// and a changed tag are.
//
// The walk uses its own stack, so the depth of the file cannot overflow the
// call stack, and it gives the event loop a turn every few hundred nodes. An
// alias counts as the node it names, so a file of aliases can ask for far more
// nodes than it has, and an alias of a large scalar for far more text: the
// walk stops after driftMaxYAMLNodes nodes or driftMaxYAMLBytes of JSON text
// and answers which cap it met. The caller then compares the two files as text
// and says so in the Finding and in the Limitation `yaml_compared_as_text`
// (both caps have their rows in the README).
import type { Turns } from "./turns.ts";
import { quoteJSONString } from "../gocompat/json.ts";
import { GoUint64 } from "../yamlv3/decode.ts";
import {
  AliasNode,
  DocumentNode,
  indicatedString,
  MappingNode,
  type Node,
  ScalarNode,
  SequenceNode,
} from "../yamlv3/node.ts";
import { appendAll } from "../gocompat/append.ts";
import {
  boolTag,
  floatTag,
  intTag,
  mapTag,
  nullTag,
  ResolveError,
  resolve,
  seqTag,
  shortTag,
  strTag,
} from "../yamlv3/resolve.ts";

/**
 * driftMaxYAMLNodes is the most nodes, aliases expanded, that one YAML file is
 * read as values. A file that needs more is compared as text.
 */
export const driftMaxYAMLNodes = 1_000_000;

/**
 * driftMaxYAMLBytes is the most JSON text, aliases expanded, that one YAML file
 * is written as. A file that needs more is compared as text.
 */
export const driftMaxYAMLBytes = 16 << 20;

/** nodesPerTurn is how many nodes the walk visits between two looks at the clock. */
const nodesPerTurn = 256;

/** YAMLCut names the cap a file met: its nodes or the bytes of its values. */
export type YAMLCut = "nodes" | "bytes";

/**
 * YAMLValues is the answer of yamlAsJSON: the JSON text, or the cap that the
 * file met (it is then compared as text), or undefined for a file that cannot
 * be read as values for another reason.
 */
export type YAMLValues = { json: Uint8Array } | { cut: YAMLCut } | undefined;

/** A work item is a literal piece of the JSON text or a node still to write. */
type Work = string | Node;

/**
 * yamlAsJSON writes the documents of a YAML file as one JSON value: the
 * document itself for a single document, a list of them for several, null for
 * none. It answers the cap that the file met (more than driftMaxYAMLNodes
 * nodes, or more than driftMaxYAMLBytes of text) and undefined where the file
 * cannot be read as values for another reason: a key that is not a scalar.
 * The turns end the walk with the error of the Run's signal.
 */
export async function yamlAsJSON(
  docs: readonly Node[],
  turns: Turns,
  caps: { maxNodes?: number; maxBytes?: number } = {},
): Promise<YAMLValues> {
  const maxNodes = caps.maxNodes ?? driftMaxYAMLNodes;
  const maxBytes = caps.maxBytes ?? driftMaxYAMLBytes;
  const parts: string[] = [];
  let bytes = 0;
  const work: Work[] = [];
  let visits = 0;
  const only = docs.length === 1 ? docs[0] : undefined;
  if (only === undefined) {
    // No document, or several: a list of documents.
    const items: Work[] = ["["];
    docs.forEach((d, i) => {
      if (i > 0) items.push(",");
      items.push(d);
    });
    items.push("]");
    appendAll(work, items.reverse());
  } else {
    work.push(only);
  }
  for (let item = work.pop(); item !== undefined; item = work.pop()) {
    if (typeof item === "string") {
      parts.push(item);
      bytes += item.length;
      continue;
    }
    if (++visits > maxNodes) {
      return { cut: "nodes" };
    }
    if (visits % nodesPerTurn === 0) {
      await turns.next();
    }
    if (bytes > maxBytes) {
      return { cut: "bytes" };
    }
    let node = item;
    // An alias is the node it names; a chain of aliases ends at a node that
    // is none (the parser accepts an alias of an alias only through one).
    while (node.kind === AliasNode) {
      if (node.alias === null) {
        return undefined;
      }
      if (++visits > maxNodes) {
        return { cut: "nodes" };
      }
      node = node.alias;
    }
    if (node.kind === DocumentNode) {
      const inner = node.content[0];
      work.push(inner ?? "null");
      continue;
    }
    // A tag that is not one of the core tags is part of the value. Its closing
    // brace goes on the stack first, so that it is written after the node.
    const wrap = explicitTag(node);
    if (wrap !== "") {
      const open = "{" + quoteJSONString(wrap, false) + ":";
      parts.push(open);
      bytes += open.length;
      work.push("}");
    }
    switch (node.kind) {
      case ScalarNode: {
        const written = scalarJSON(node);
        parts.push(written);
        bytes += written.length;
        break;
      }
      case SequenceNode: {
        const items: Work[] = ["["];
        node.content.forEach((c, i) => {
          if (i > 0) items.push(",");
          items.push(c);
        });
        items.push("]");
        appendAll(work, items.reverse());
        break;
      }
      case MappingNode: {
        const items: Work[] = ["{"];
        for (let i = 0; i + 1 < node.content.length; i += 2) {
          const key = scalarKey(node.content[i]);
          if (key === undefined) {
            return undefined;
          }
          if (i > 0) items.push(",");
          items.push(quoteJSONString(key, false) + ":");
          const value = node.content[i + 1];
          if (value === undefined) {
            return undefined;
          }
          items.push(value);
        }
        items.push("}");
        appendAll(work, items.reverse());
        break;
      }
      default:
        return undefined;
    }
  }
  if (bytes > maxBytes) {
    return { cut: "bytes" };
  }
  return { json: Buffer.from(parts.join(""), "utf8") };
}

/**
 * explicitTag is the tag a node carries by its own writing when it is not a
 * core tag, or "". The tag a parser gives a plain or quoted scalar is not
 * written by the file.
 */
function explicitTag(n: Node): string {
  if (n.tag === "" || n.tag === "!") {
    return "";
  }
  const short = shortTag(n.tag);
  switch (short) {
    case strTag:
    case nullTag:
    case boolTag:
    case intTag:
    case floatTag:
    case mapTag:
    case seqTag:
    case "!!timestamp":
    case "!!binary":
    case "!!merge":
      return "";
  }
  return short;
}

/** scalarKey is the text of a mapping key that is a scalar (or an alias of one). */
function scalarKey(n: Node | undefined): string | undefined {
  let node = n;
  for (let hops = 0; node?.kind === AliasNode; hops++) {
    if (hops > 64) {
      return undefined;
    }
    node = node.alias ?? undefined;
  }
  return node?.kind === ScalarNode ? node.value : undefined;
}

/** scalarJSON is the JSON text of a scalar by its resolved type. */
function scalarJSON(n: Node): string {
  if (indicatedString(n)) {
    return quoteJSONString(n.value, false);
  }
  let tag: string;
  let value: unknown;
  try {
    [tag, value] = resolve(n.tag === "!" ? "" : n.tag, n.value);
  } catch (err) {
    if (err instanceof ResolveError) {
      return quoteJSONString(n.value, false);
    }
    throw err;
  }
  switch (shortTag(tag)) {
    case nullTag:
      return "null";
    case boolTag:
      return value === true ? "true" : "false";
    case intTag:
      return value instanceof GoUint64 ? String(value.value) : String(value);
    case floatTag:
      // JSON has no infinity or NaN: they are written as their names, so that
      // .inf and .Inf are one value.
      return typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : quoteJSONString(String(value), false);
    case strTag:
      return quoteJSONString(n.value, false);
  }
  // A timestamp, a binary or a value of a tag the tool does not know: the
  // text as written, with its tag when it has one.
  return quoteJSONString(n.value, false);
}
