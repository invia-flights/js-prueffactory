import { match } from "../gocompat/path.ts";

// globMatch says whether the path, as its segments, is matched by the
// pattern, as its segments. A segment `**` matches any number of path
// segments, none included; every other pattern segment matches one path
// segment and follows path.Match (`*`, `?`, `[…]`, `\`). A pattern segment
// that path.Match calls malformed matches nothing.
//
// One matcher serves the test file patterns of Mocha and Node and the
// `workspaces` patterns, so what a pattern means is the same in both. Its
// time is bounded by the length of the pattern times the length of the path:
// neighbouring `**` segments count once, and the matcher walks the path one
// segment at a time with the set of pattern positions that can still match,
// so a pattern position is never tried twice for a path position.
export function globMatch(
  pattern: readonly string[],
  path: readonly string[],
): boolean {
  const pat: string[] = [];
  for (const seg of pattern) {
    if (seg === "**" && pat[pat.length - 1] === "**") continue;
    pat.push(seg);
  }
  const end = pat.length;

  // reach is the set of pattern positions that match the path read so far;
  // a `**` also stands for the position after it, which it may match empty.
  let reach = new Set<number>();
  const add = (set: Set<number>, i: number) => {
    set.add(i);
    if (pat[i] === "**") set.add(i + 1);
  };
  add(reach, 0);

  for (const seg of path) {
    const next = new Set<number>();
    for (const i of reach) {
      if (i >= end) continue;
      const p = pat[i] ?? "";
      if (p === "**") add(next, i);
      else if (match(p, seg) === true) add(next, i + 1);
    }
    if (next.size === 0) return false;
    reach = next;
  }
  return reach.has(end);
}
