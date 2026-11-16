// The cut of a list of names. Text of a tool or of the project is cut by the
// helpers of cut_redacted.ts, which take the Run's Redactor; this module has
// no function that shortens text.

/** cutList shortens a list to n entries and says how many were left out. */
export function cutList(list: readonly string[], n: number): string[] {
  if (list.length <= n) {
    return [...list];
  }
  return [...list.slice(0, n), `and ${String(list.length - n)} more`];
}

/** plural is "s" for any count but one. */
export function plural(n: number): string {
  return n === 1 ? "" : "s";
}
