// The depth guard for parsed project documents (spec 15, P1). A project
// controls how deeply a YAML or JSON file nests, and a native reader that walks
// or converts such a document must not take the stack of the tool with it.
// The readers of this build use loops with an explicit stack, so the guard is
// a decision and not the only protection: a document that nests deeper than
// maxDocumentDepth levels is not examined, and the Check that skipped it says
// so in one Limitation.
//
// A level is one open sequence, mapping or JSON array or object. A scalar is
// level 0, so `[[1]]` is two levels deep. The parsers themselves keep Go's
// limit of 10,000 levels and Go's text: artifacts.structured still says
// whether a deep file parses.
import type { Limitation } from "../resultset/types.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { cutList } from "./cut_text.ts";
import { shownPath } from "./shown_text.ts";

/** maxDocumentDepth is the deepest nesting of a document that a native reader examines. */
export const maxDocumentDepth = 1000;

/** reasonDocumentTooDeep is the Limitation code for files left out because of maxDocumentDepth. */
export const reasonDocumentTooDeep = "document_too_deep";

/**
 * jsonTooDeep says whether a JSON text nests deeper than limit levels. It
 * reads brackets outside strings and checks no syntax, so it gives an answer
 * for text that does not parse as well.
 */
export function jsonTooDeep(
  data: Uint8Array,
  limit: number = maxDocumentDepth,
): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (inString) {
      if (c === 0x5c) {
        i++; // the escaped byte
      } else if (c === 0x22) {
        inString = false;
      }
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x5b || c === 0x7b) {
      depth++;
      if (depth > limit) {
        return true;
      }
    } else if (c === 0x5d || c === 0x7d) {
      depth = Math.max(0, depth - 1);
    }
  }
  return false;
}

/**
 * nodesTooDeep says whether one of the YAML documents nests deeper than limit
 * levels. It walks the nodes with a stack of its own and does not follow
 * aliases, so a file full of them costs no more than its size.
 */
export function nodesTooDeep(
  docs: readonly yaml.Node[],
  limit: number = maxDocumentDepth,
): boolean {
  for (const doc of docs) {
    const stack: [node: yaml.Node, depth: number][] = [[doc, 0]];
    for (;;) {
      const top = stack.pop();
      if (top === undefined) {
        break;
      }
      const [node, depth] = top;
      const level =
        node.kind === yaml.SequenceNode || node.kind === yaml.MappingNode
          ? depth + 1
          : depth;
      if (level > limit) {
        return true;
      }
      if (node.kind === yaml.AliasNode) {
        continue;
      }
      for (const child of node.content) {
        stack.push([child, level]);
      }
    }
  }
  return false;
}

/**
 * yamlTooDeep says whether a YAML file has a document nested deeper than
 * limit levels. The documents are the ones before the first that does not
 * parse: such a document is YAML that artifacts.structured reports.
 */
export function yamlTooDeep(
  data: Uint8Array,
  limit: number = maxDocumentDepth,
): boolean {
  const dec = new yaml.Decoder(data);
  const docs: yaml.Node[] = [];
  for (;;) {
    let doc: yaml.Node | null;
    try {
      doc = dec.decode();
    } catch {
      break;
    }
    if (doc === null) {
      break;
    }
    docs.push(doc);
  }
  return nodesTooDeep(docs, limit);
}

/**
 * tooDeepLimitation names the files a Check left unexamined because of
 * maxDocumentDepth, at most 20 of them, or returns nothing when there are
 * none. paths are project-relative paths in the order the Check found them.
 */
export function tooDeepLimitation(
  checkID: string,
  paths: readonly string[],
): Limitation[] {
  if (paths.length === 0) {
    return [];
  }
  return [
    {
      reason_code: reasonDocumentTooDeep,
      message: `${String(paths.length)} files nest deeper than 1,000 levels and were not examined: ${cutList(paths.map(shownPath), 20).join(", ")}`,
      check_id: checkID,
      path: null,
    },
  ];
}
