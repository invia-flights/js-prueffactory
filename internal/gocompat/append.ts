// Go's append(s, t...) for a list of any length.

/**
 * appendAll adds every element of items to the end of target, in order
 * (Go: target = append(target, items...)).
 *
 * It is a loop on purpose. `target.push(...items)` puts every element of items
 * on the call stack, and V8 gives up at about 120,000 of them with a
 * RangeError, so a project that makes a tool answer with that many results
 * would end the Check as "the Check panicked". The same holds for any call
 * that spreads an array whose length the project decides; the ESLint rule
 * `no-restricted-syntax` of eslint.config.js refuses such a call.
 */
export function appendAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) {
    target.push(item);
  }
}
