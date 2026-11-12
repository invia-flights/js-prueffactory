// The registration of the values of env files and compose `environment`
// sections with the Redactor, under the env rule and the cap on text-only
// values (spec 21, finding S8).

import { sortStrings } from "../gocompat/strings.ts";
import { type Env, looksLikeSecret, selectEnv } from "./envvalues.ts";
import type { Redactor } from "./redact.ts";

/**
 * MaxTextOnlyValues is how many text-only values the env rule registers in
 * one Run. Each is replaced in every text, so their number bounds the work of
 * redaction. Values from the secret scan and from .npmrc files have no cap.
 */
export const MaxTextOnlyValues = 10_000;

// shownSource keeps a label to printable ASCII, since a file name is project text.
function shownSource(s: string): string {
  return s.replaceAll(/[^ -~]/g, "?");
}

/**
 * EnvRegistry registers the secret-looking values of environments with a
 * Redactor, as text-only values, and remembers the names of the variables
 * whose values it left readable.
 */
export class EnvRegistry {
  readonly #redactor: Redactor;
  readonly #textOnly = new Set<string>();
  readonly #ruleLeft = new Set<string>();
  readonly #registered = new Set<string>();
  readonly #capped = new Set<string>();
  #cappedValues = 0;

  constructor(redactor: Redactor) {
    this.#redactor = redactor;
  }

  /**
   * take applies the env rule to one environment, which `where` names for the
   * diagnostics (".env.production", "Service app environment"). A value
   * beyond the MaxTextOnlyValues-th stays readable and counts.
   */
  take(where: string, env: Env): void {
    const sel = selectEnv(env);
    const label = shownSource(where);
    for (const v of sel.values) {
      const name = sel.variables.get(v) ?? "";
      if (!this.#textOnly.has(v) && this.#textOnly.size >= MaxTextOnlyValues) {
        this.#capped.add(name);
        this.#cappedValues++;
        continue;
      }
      this.#textOnly.add(v);
      this.#redactor.addTextOnlyFrom(`${label} ${sel.sources.get(v) ?? ""}`, v);
    }
    for (const name of sel.left) {
      this.#ruleLeft.add(name);
    }
    const entries: Iterable<[string, string]> =
      env instanceof Map
        ? (env as ReadonlyMap<string, string>)
        : Object.entries(env as Readonly<Record<string, string>>);
    for (const [name, v] of entries) {
      if (looksLikeSecret(name, v)) {
        this.#registered.add(name);
      }
    }
  }

  /**
   * left are the names of the variables whose values stay readable, sorted:
   * those the rule left readable, unless another environment had a value
   * under the same name that it redacted, and those that were beyond the cap.
   */
  get left(): string[] {
    const names = new Set(this.#capped);
    for (const name of this.#ruleLeft) {
      if (!this.#registered.has(name)) {
        names.add(name);
      }
    }
    return sortStrings([...names]);
  }

  /** cappedValues is how many values stayed readable because of the cap. */
  get cappedValues(): number {
    return this.#cappedValues;
  }
}
