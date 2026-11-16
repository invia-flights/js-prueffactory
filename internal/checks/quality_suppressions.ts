import { createHash } from "node:crypto";

import { type FileClass, Source, TestCode } from "../discovery/discovery.ts";
import { base, ext as pathExt } from "../gocompat/path.ts";
import { compareBytes, toLower } from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import {
  Applicable,
  type FileHash,
  type Inventory,
  NotApplicable,
  StatusCompleted,
  StatusPartial,
  type SuppressionCount,
} from "../resultset/types.ts";
import { newLimitation } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import { isBinary } from "./quality_size.ts";
import type { Input, Result } from "./input.ts";
import { readFailure } from "../gocompat/os.ts";
import {
  errNotRegular,
  errTooLarge,
  readProjectFile,
  tooLargeLimitation,
} from "./readcap.ts";
import { shownPath } from "./shown_text.ts";
import { countCommentSuppressions } from "./quality_suppressions_scan.ts";
import { Turns } from "./turns.ts";
import { isKnipConfigName } from "./knip_config_names.ts";
import { examinesFileClass } from "./file_class_table.ts";

export const qualitySuppressionsID = "quality.suppressions";

// qualitySuppressions counts comment Suppressions in Source code and Test code
// by kind and File class. It is native: it reads the host-side Snapshot copy
// and starts no container. Test data and Build output are not counted, because
// Test data may contain them on purpose and generated files are not the
// project's own choice.
//
// The same pass records the SHA-256 of every Test code file and of every test,
// lint, coverage and TypeScript config file, manifest and lockfile in the
// Inventory. Suppressions set in config files are not counted, and the hashes
// are what makes a change to them visible.
export const qualitySuppressions: Check = {
  applicability(_p, c) {
    if (c.package !== null) {
      return [
        NotApplicable,
        "quality.suppressions examines the whole project, and this is a package Context",
      ];
    }
    return [Applicable, ""];
  },

  run(signal, input) {
    return runSuppressions(signal, input);
  },
};

register(qualitySuppressionsID, qualitySuppressions);

/**
 * suppressionKinds lists the kinds in report order. Group i + 1 of
 * suppressionRE is kind i for the first seventeen; the last two kinds are found
 * only in the comments of JavaScript and TypeScript files (see
 * quality_suppressions_scan.ts). Closing and re-enabling forms such as
 * `eslint-enable`, `c8 ignore stop`, `biome-ignore-end` and
 * `jscpd:ignore-end` are not Suppressions.
 */
export const suppressionKinds: readonly string[] = [
  "eslint-disable",
  "biome-ignore",
  "@ts-ignore",
  "@ts-expect-error",
  "@ts-nocheck",
  "c8 ignore",
  "istanbul ignore",
  "node:coverage ignore",
  "gitleaks:allow",
  "hadolint ignore",
  "shellcheck disable",
  "jscpd:ignore-start",
  "stryker disable",
  "njsscan-ignore",
  "nosemgrep",
  "type-coverage:ignore-line",
  "type-coverage:ignore-next-line",
  "eslint rule off",
  "v8 ignore",
];

/**
 * suppressionRE finds a directive that starts a comment: a comment opener
 * (`//`, `/*`, a leading `*` of a block comment, `#` or `<!--`), optional
 * white space, then one of the kinds, each in its own capture group, in the
 * order of suppressionKinds. A word in a string or in the middle of a sentence
 * is therefore not counted.
 *
 * It is a literal so that the rule against slow regular expressions reads it.
 * `[\t\n\f\r ]` is RE2's \s: JavaScript's \s also holds \v, U+00A0 and the
 * other Unicode spaces, which RE2 does not. The stryker kind is RE2's
 * (?i:word): every letter in both cases, with the characters that Unicode
 * simple case folding adds for s (U+017F) and k (U+212A).
 *
 * Go's RE2 runs in linear time and a backtracking engine must too, because
 * the text is the project's: a line of ten thousand slashes would cost ten
 * thousand tries of ten thousand each. The slash opener therefore starts only
 * at the start of a run of slashes. A shorter run cannot match where the whole
 * run does not (the next character would be a slash, which neither white space
 * nor any kind starts with), and a start inside a run is found at its start
 * first, so the matches are the same.
 */
const suppressionRE =
  /(?:(?<!\/)\/\/+|\/\*+|<!--|#|^[\t\n\f\r ]*\*+)[\t\n\f\r ]*(?:(eslint-disable(?:-next-line|-line)?\b)|(biome-ignore(?:-all|-start)?\b)|(@ts-ignore\b)|(@ts-expect-error\b)|(@ts-nocheck\b)|(c8[\t\n\f\r ]+ignore[\t\n\f\r ]+(?:next|start|file)\b)|(istanbul[\t\n\f\r ]+ignore[\t\n\f\r ]+(?:next|if|else|file)\b)|(node:coverage[\t\n\f\r ]+(?:ignore[\t\n\f\r ]+next|disable)\b)|(gitleaks:allow\b)|(hadolint[\t\n\f\r ]+ignore[\t\n\f\r ]*=)|(shellcheck[\t\n\f\r ]+disable[\t\n\f\r ]*=)|(jscpd:ignore-start\b)|([sS\u017f][tT][rR][yY][kK\u212a][eE][rR][\t\n\f\r ]+[dD][iI][sS\u017f][aA][bB][lL][eE]\b)|(njsscan-ignore\b)|(nosemgrep\b)|(type-coverage:ignore-line\b)|(type-coverage:ignore-next-line\b))/g;

/**
 * isScript reports whether a file is JavaScript or TypeScript, the files whose
 * comments are told from their literals.
 */
function isScript(rel: string): boolean {
  switch (toLower(pathExt(rel))) {
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".jsx":
    case ".ts":
    case ".mts":
    case ".cts":
    case ".tsx":
      return true;
  }
  return false;
}

/**
 * countFileSuppressions returns the number of Suppressions of each kind in a
 * file. A JavaScript or TypeScript file is read as comments: a directive
 * counts only in a comment, and a block comment may span lines. Any other file,
 * and a script that cannot be read to the end (a block comment or a template
 * literal that is never closed), is read line by line.
 *
 * A mistake of the scanner must never hide a Suppression. The scanner drops a
 * directive in a string or a regular expression only when it is sure of the
 * file: when it had to guess (a string or regular expression without its
 * closing character at the end of the line, a slash after a closing brace) the
 * file counts, for each kind, the larger of the scanner's count and the line
 * match's count.
 */
export async function countFileSuppressions(
  rel: string,
  data: Uint8Array,
  turns: Turns,
): Promise<Map<string, number>> {
  if (isScript(rel)) {
    const scanned = await countCommentSuppressions(goString(data), turns);
    if (scanned !== null) {
      if (!scanned.unsure) {
        return scanned.counts;
      }
      const counts = scanned.counts;
      for (const [kind, n] of countSuppressions(data)) {
        if (n > (counts.get(kind) ?? 0)) {
          counts.set(kind, n);
        }
      }
      return counts;
    }
  }
  return countSuppressions(data);
}

/**
 * countSuppressions returns the number of Suppressions of each kind in a file,
 * line by line.
 */
export function countSuppressions(data: Uint8Array): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of goString(data).split("\n")) {
    suppressionRE.lastIndex = 0;
    for (;;) {
      const m = suppressionRE.exec(line);
      if (m === null) {
        break;
      }
      suppressionKinds.forEach((kind, i) => {
        if (m[i + 1] !== undefined) {
          counts.set(kind, (counts.get(kind) ?? 0) + 1);
        }
      });
    }
  }
  return counts;
}

/**
 * configRole returns the Inventory role of a test, lint, coverage, Knip or
 * TypeScript config file, a manifest or a lockfile, or "" for any other file.
 */
export function configRole(rel: string): string {
  const name = base(rel);
  switch (name) {
    case "package.json":
      return "manifest";
    case "package-lock.json":
    case "npm-shrinkwrap.json":
    case "yarn.lock":
    case "pnpm-lock.yaml":
    case "bun.lock":
    case "bun.lockb":
      return "lockfile";
    case ".eslintignore":
    case "biome.json":
    case "biome.jsonc":
      return "lint_config";
  }
  // The config files of Knip: a config of `"ignore": ["**"]` empties
  // quality.unused, so the hash makes an attempt that adds one visible.
  if (isKnipConfigName(name)) {
    return "knip_config";
  }
  const hasPrefix = (...prefixes: string[]): boolean =>
    prefixes.some((p) => name.startsWith(p));
  if (
    hasPrefix(
      ".mocharc",
      "jest.config.",
      "vitest.config.",
      "vitest.workspace.",
      "ava.config.",
      "karma.conf.",
      ".taprc",
    )
  ) {
    return "test_config";
  }
  if (hasPrefix("eslint.config.", ".eslintrc")) {
    return "lint_config";
  }
  if (hasPrefix(".c8rc", ".nycrc", "c8.config.", ".istanbul")) {
    return "coverage_config";
  }
  if (
    (name.startsWith("tsconfig") || name.startsWith("jsconfig")) &&
    name.endsWith(".json")
  ) {
    return "typescript_config";
  }
  return "";
}

async function runSuppressions(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const res: Result = {
    status: StatusCompleted,
    limitations: [
      newLimitation({
        reason_code: "config_suppressions_not_counted",
        message:
          "Suppressions set in config files, such as ESLint rule overrides, ignore patterns and TypeScript " +
          "compiler options, are not counted. The Inventory's config file hashes make changes to them visible.",
        check_id: qualitySuppressionsID,
      }),
    ],
  };

  const counts = new Map<string, number>();
  const fileHashes: FileHash[] = [];
  let unreadable = 0;
  let firstErr = "";
  const tooLarge: string[] = [];
  const turns = new Turns(signal);

  for (const f of input.project.files) {
    await turns.next();
    if (!examinesFileClass("quality.suppressions", f.class)) {
      continue;
    }
    let role = configRole(f.path);
    if (role === "" && f.class === TestCode) {
      role = "test_code";
    }
    let data: Uint8Array;
    try {
      data = readProjectFile(input, f.path);
    } catch (err) {
      if (err === errNotRegular) {
        continue;
      }
      if (err === errTooLarge) {
        tooLarge.push(f.path);
        continue;
      }
      if (++unreadable === 1) {
        firstErr = shownPath(f.path) + ": " + readFailure(err);
      }
      continue;
    }
    if (role !== "") {
      fileHashes.push({
        path: f.path,
        role,
        sha256: createHash("sha256").update(data).digest("hex"),
      });
    }
    if (isBinary(data) || isProse(f.path)) {
      continue;
    }
    for (const [kind, n] of await countFileSuppressions(f.path, data, turns)) {
      const key = kind + "\x00" + f.class;
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
  }

  const suppressions: SuppressionCount[] = [];
  for (const kind of suppressionKinds) {
    for (const class_ of [Source, TestCode] as FileClass[]) {
      const n = counts.get(kind + "\x00" + class_) ?? 0;
      if (n > 0) {
        suppressions.push({ kind, file_class: class_, count: n });
      }
    }
  }
  fileHashes.sort((a, b) => compareBytes(a.path, b.path));
  const inv: Inventory = {
    tests: [],
    test_suites: [],
    test_files: [],
    suppressions,
    file_hashes: fileHashes,
    size: [],
    moved_test_files: [],
  };
  res.inventory = inv;
  res.limitations = [
    ...(res.limitations ?? []),
    ...tooLargeLimitation(qualitySuppressionsID, tooLarge),
  ];

  if (unreadable > 0) {
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason = `${String(unreadable)} file(s) could not be read and are not counted or hashed, for example ${firstErr}`;
  }
  return res;
}

/**
 * isProse reports whether a file is documentation. Its text talks about
 * directives instead of using them, so it is not scanned.
 */
function isProse(rel: string): boolean {
  switch (toLower(pathExt(rel))) {
    case ".md":
    case ".markdown":
    case ".txt":
    case ".rst":
    case ".adoc":
      return true;
  }
  return false;
}
