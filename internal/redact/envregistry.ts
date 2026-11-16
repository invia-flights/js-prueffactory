// The registration of the values of env files and compose `environment`
// sections with the Redactor, under the env rule and the cap on text-only
// values (spec 21, finding S8).

import { sortStrings } from "../gocompat/strings.ts";
import { type Env, looksLikeSecret, selectEnv } from "./envvalues.ts";
import { isWholeWordValue, type Redactor } from "./redact.ts";

/**
 * MaxTextOnlyValues is how many text-only values the env rule registers in
 * one Run. Each is replaced in every text, so their number bounds the work of
 * redaction. Values from the secret scan and from .npmrc files have no cap.
 */
export const MaxTextOnlyValues = 10_000;

/**
 * MaxEnvNames is how many variable names the registry keeps of each kind (left
 * readable, beyond the cap, replaced as whole words only, registered). Env
 * files can hold hundreds of megabytes of names; the Report lists at most this
 * many and says how many it left out (unlistedNames).
 */
export const MaxEnvNames = 10_000;

/** MaxEnvNameLength cuts a variable name before it is kept; the Report shows only names of 128 characters or fewer. */
const MaxEnvNameLength = 256;

/**
 * ShortSecretSource is the source under which the Redactor counts the URL
 * passwords of env files and Service environments that were too short.
 */
export const ShortSecretSource = "env files and Service environments";

// shownSource keeps a label to printable ASCII, since a file name is project text.
function shownSource(s: string): string {
  return s.replaceAll(/[^ -~]/g, "?");
}

/**
 * cutName keeps the first MaxEnvNameLength characters of a name, never half of
 * a character that has two UTF-16 units. The name can be megabytes long, so
 * only the part that can hold that many characters is split into them.
 */
function cutName(name: string): string {
  if (name.length <= MaxEnvNameLength) {
    return name;
  }
  return Array.from(name.slice(0, 2 * MaxEnvNameLength))
    .slice(0, MaxEnvNameLength)
    .join("");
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
  readonly #wholeWord = new Set<string>();
  #cappedValues = 0;
  #unlistedNames = 0;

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
        this.#keep(this.#capped, name);
        this.#cappedValues++;
        continue;
      }
      if (isWholeWordValue(v)) {
        this.#keep(this.#wholeWord, name);
      }
      this.#textOnly.add(v);
      this.#redactor.addTextOnlyFrom(`${label} ${sel.sources.get(v) ?? ""}`, v);
    }
    for (const name of sel.left) {
      this.#keep(this.#ruleLeft, name);
    }
    for (const password of sel.shortPasswords) {
      this.#redactor.noteShortSecret(ShortSecretSource, password);
    }
    const entries: Iterable<[string, string]> =
      env instanceof Map
        ? (env as ReadonlyMap<string, string>)
        : Object.entries(env as Readonly<Record<string, string>>);
    for (const [name, v] of entries) {
      // A full set only means that a name may be listed as left readable
      // although another environment registered it: the safe direction.
      if (looksLikeSecret(name, v) && this.#registered.size < MaxEnvNames) {
        this.#registered.add(cutName(name));
      }
    }
  }

  // keep remembers a name in a set, up to the cap on names.
  #keep(set: Set<string>, name: string): void {
    const n = cutName(name);
    if (set.has(n)) {
      return;
    }
    if (set.size >= MaxEnvNames) {
      this.#unlistedNames++;
      return;
    }
    set.add(n);
  }

  /**
   * left are the names of the variables whose values stay readable, sorted:
   * those the rule left readable, unless another environment had a value
   * under the same name that it redacted, those that were beyond the cap, and
   * those whose short value made of letters is replaced as a whole word only
   * and so stays readable inside longer words (see wholeWord).
   */
  get left(): string[] {
    const names = new Set([...this.#capped, ...this.#wholeWord]);
    for (const name of this.#ruleLeft) {
      if (!this.#registered.has(name)) {
        names.add(name);
      }
    }
    return sortStrings([...names]);
  }

  /**
   * wholeWord are the names of the variables with a short value made of
   * letters, which the Redactor replaces as a whole word only, sorted.
   */
  get wholeWord(): string[] {
    return sortStrings([...this.#wholeWord]);
  }

  /**
   * unlistedNames is how many names beyond the cap of MaxEnvNames per kind
   * the registry did not keep. Such a name is in no list.
   */
  get unlistedNames(): number {
    return this.#unlistedNames;
  }

  /** cappedValues is how many values stayed readable because of the cap. */
  get cappedValues(): number {
    return this.#cappedValues;
  }
}
