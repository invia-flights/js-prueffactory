import { nodeOptionTakesValue } from "./node_options.ts";
import type { MochaArg } from "./testfiles.ts";

// parseNodeTestArgs splits the arguments of `node … --test …` into options
// and test file arguments. It knows which options take their value as the
// next word. Everything after `--` is a test file argument, and the `--`
// itself is an item named "--".
export function parseNodeTestArgs(args: readonly string[]): MochaArg[] {
  const out: MochaArg[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      out.push({ words: [a], name: "--", value: "", file: false });
      for (const rest of args.slice(i + 1)) {
        out.push({ words: [rest], name: "", value: rest, file: true });
      }
      return out;
    }
    if (!a.startsWith("-") || a === "-") {
      out.push({ words: [a], name: "", value: a, file: true });
      continue;
    }
    const [name, value, hasValue] = cut(a.replace(/^-+/, ""), "=");
    const item: MochaArg = { words: [a], name, value, file: false };
    if (!hasValue && nodeOptionTakesValue(a) && i + 1 < args.length) {
      i++;
      const next = args[i] ?? "";
      item.words = [...item.words, next];
      item.value = next;
    }
    out.push(item);
  }
  return out;
}

// cut is strings.Cut.
export function cut(s: string, sep: string): [string, string, boolean] {
  const i = s.indexOf(sep);
  if (i < 0) return [s, "", false];
  return [s.slice(0, i), s.slice(i + sep.length), true];
}
