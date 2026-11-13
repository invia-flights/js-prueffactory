// What a JSON file may hold beyond strict JSON (spec 18, P2). One table maps
// the name of a file to what the tool that reads the file accepts, so that a
// comment in a file of a known tool is not a Finding and the next tool is one
// entry and one test. artifacts.structured judges a JSON file by this table.
//
// Each entry carries `source`, the documentation or source code of the reader
// that says what it accepts, and `says`, what that source says; a fast test
// fails for an entry without them. A file that no entry names is strict JSON,
// except that a commented config file of a tool the table does not know is a
// warning (isToolConfigFile).
//
// Only a file that ends in .json or .jsonc is a target of artifacts.structured
// (structuredKindOf). An entry for a name without that extension (.eslintrc,
// .swcrc, .babelrc) says what the reader accepts and takes effect only if such
// a name ever becomes a target: an extensionless file may be YAML or JSON5,
// which this reader does not tell apart.
import { base, dir, match } from "../gocompat/path.ts";
import {
  type Schema,
  unmarshal as unmarshalJSON,
} from "../gocompat/unmarshal.ts";
import { stripJSONC } from "../discovery/jsonc.ts";

/**
 * JSONAllows is what a JSON file may hold beyond strict JSON: comments only,
 * comments and trailing commas, or nothing.
 */
export type JSONAllows =
  "strict" | "commentsOnly" | "commentsAndTrailingCommas";

/** JSONFileEntry is one row of the table. */
export interface JSONFileEntry {
  /** names says which files the entry covers, for a reader of the table. */
  readonly names: string;
  readonly allows: JSONAllows;
  /** source is the page or the source file of the reader that says so. */
  readonly source: string;
  /**
   * says is what the source says about comments and trailing commas, and only
   * that. A source that is a branch (main) says "main branch, read 2026-11":
   * the page may have changed since.
   */
  readonly says: string;
  /**
   * unconfirmed is what the entry allows and the source does not state. The
   * entry stays (a file that may hold comments is no defect when it holds
   * them, and the Check gates only for real defects), and a fast test lists
   * every entry that has one, so that a reader of the table sees what is a
   * judgement. Absent for an entry whose source states all it allows.
   */
  readonly unconfirmed?: string;
  /** covers decides by the project-relative path with "/" separators. */
  readonly covers: (rel: string) => boolean;
}

function named(...names: string[]): (rel: string) => boolean {
  return (rel) => names.includes(base(rel));
}

/** below says whether a folder with one of these names holds the file, at any depth. */
function below(...folders: string[]): (rel: string) => boolean {
  return (rel) => {
    const parts = dir(rel).split("/");
    return parts.some((p) => folders.includes(p));
  };
}

function globbed(...patterns: string[]): (rel: string) => boolean {
  return (rel) => patterns.some((p) => match(p, base(rel)) === true);
}

/**
 * jsonFileTable is the table. The first entry that covers a file decides, so
 * the strict entries come first, and the files named by file name come before
 * the folders.
 */
export const jsonFileTable: readonly JSONFileEntry[] = [
  {
    names: "package.json, package-lock.json, npm-shrinkwrap.json",
    allows: "strict",
    source: "https://docs.npmjs.com/cli/configuring-npm/package-json",
    says: "npm and Node read a manifest and a lockfile as strict JSON (JSON.parse), so a comment or a trailing comma is a parse error; the code of the project loads such files the same way",
    covers: named("package.json", "package-lock.json", "npm-shrinkwrap.json"),
  },
  {
    names: ".mocharc.json, .mocharc.jsonc",
    allows: "commentsOnly",
    source: "https://github.com/mochajs/mocha/blob/v10.8.2/lib/cli/config.js",
    says: "lib/cli/config.js: json: filepath => JSON.parse(require('strip-json-comments')(fs.readFileSync(filepath, 'utf8'))), the parser of every config file that is not YAML or JavaScript, so .mocharc.json and .mocharc.jsonc; strip-json-comments removes comments and, without its trailingCommas option, leaves trailing commas",
    covers: named(".mocharc.json", ".mocharc.jsonc"),
  },
  {
    names: ".eslintrc, .eslintrc.json",
    allows: "commentsOnly",
    source:
      "https://github.com/eslint/eslintrc/blob/main/lib/config-array-factory.js",
    says: "main branch, read 2026-11: loadJSONConfigFile reads .eslintrc.json as JSON.parse(stripComments(text)); an extensionless .eslintrc goes to loadLegacyConfigFile, yaml.load(stripComments(text)); strip-json-comments leaves trailing commas",
    covers: named(".eslintrc", ".eslintrc.json"),
  },
  {
    names: "biome.json",
    allows: "commentsOnly",
    source:
      "https://biomejs.dev/reference/configuration/ and https://github.com/biomejs/biome/blob/main/crates/biome_service/src/file_handlers/json.rs",
    says: "main branch, read 2026-11: the reference says json.parser.allowComments and allowTrailingCommas default to the file type's behaviour and that only biome.jsonc always allows both; the JSON handler forces both on for biome.jsonc alone and the configuration loader of biome.json rejects trailing commas",
    covers: named("biome.json"),
  },
  {
    names: "*.jsonc, biome.jsonc",
    allows: "commentsAndTrailingCommas",
    source:
      "https://code.visualstudio.com/docs/languages/json#_json-with-comments",
    says: "VS Code's JSON with Comments (jsonc) mode accepts // and /* */ comments and trailing commas",
    unconfirmed:
      "the page is about VS Code: it does not say that the reader of every tool that names a .jsonc file accepts trailing commas (.mocharc.jsonc does not and has an entry of its own)",
    covers: globbed("*.jsonc"),
  },
  {
    names: "tsconfig*.json, jsconfig*.json",
    allows: "commentsAndTrailingCommas",
    source:
      "https://github.com/microsoft/TypeScript/blob/main/src/compiler/parser.ts (parseJsonText, which readConfigFile uses) and https://typedoc.org/documents/Options.Configuration.html",
    says: 'main branch, read 2026-11: TypeScript\'s own JSON reader skips comments and accepts trailing commas; the TypeDoc page states it as "Like tsconfig.json, JSON configuration files are parsed as JSONC, which means that you can safely use trailing commas and comments in your file"',
    covers: globbed("tsconfig*.json", "jsconfig*.json"),
  },
  {
    names: "devcontainer.json, .devcontainer.json",
    allows: "commentsAndTrailingCommas",
    source:
      "https://containers.dev/implementors/spec/ and https://code.visualstudio.com/docs/languages/json#_json-with-comments",
    says: 'the dev container specification says the metadata is stored "in a JSON with Comments file called devcontainer.json"; the VS Code page says its JSON with Comments mode accepts comments and trailing commas',
    unconfirmed:
      'neither page says that the reader of the dev container tooling accepts trailing commas; the entry reads "JSON with Comments" as the mode of the VS Code page',
    covers: named("devcontainer.json", ".devcontainer.json"),
  },
  {
    names: "deno.json",
    allows: "commentsAndTrailingCommas",
    source: "https://docs.deno.com/runtime/fundamentals/configuration/",
    says: 'the page says "It supports .json and .jsonc extensions, so with deno.jsonc you can add comments and trailing commas"',
    unconfirmed:
      "the page states comments and trailing commas for deno.jsonc; it does not say in so many words that deno.json takes them too",
    covers: named("deno.json"),
  },
  {
    names: "turbo.json",
    allows: "commentsAndTrailingCommas",
    source: "https://turborepo.dev/docs/reference/configuration",
    says: 'the page recommends turbo.jsonc "to add comments to your configuration with IDE support" and shows // comments in turbo.json blocks',
    unconfirmed: "the page does not say that trailing commas are accepted",
    covers: named("turbo.json"),
  },
  {
    names: "typedoc.json",
    allows: "commentsAndTrailingCommas",
    source: "https://typedoc.org/documents/Options.Configuration.html",
    says: '"Like tsconfig.json, JSON configuration files are parsed as JSONC, which means that you can safely use trailing commas and comments in your file"',
    covers: named("typedoc.json"),
  },
  {
    names: "api-extractor.json",
    allows: "commentsAndTrailingCommas",
    source:
      "https://github.com/microsoft/rushstack/blob/main/libraries/node-core-library/src/JsonFile.ts",
    says: "main branch, read 2026-11: API Extractor loads its file with JsonFile.load, which calls jju.parse in the json5 mode by default, so comments and trailing commas are accepted",
    covers: named("api-extractor.json"),
  },
  {
    names: ".swcrc",
    allows: "commentsAndTrailingCommas",
    source: "https://swc.rs/docs/configuration/swcrc",
    says: "the page's own .swcrc examples hold // comments and trailing commas",
    unconfirmed:
      "the page does not state the syntax of the file as a rule: only its examples show comments and trailing commas",
    covers: named(".swcrc"),
  },
  {
    names: "babel.config.json, .babelrc, .babelrc.json",
    allows: "commentsAndTrailingCommas",
    source: "https://babeljs.io/docs/config-files",
    says: '"babel.config.json and .babelrc.json are parsed as JSON5"; ".babelrc is an alias for .babelrc.json"; JSON5 accepts comments and trailing commas',
    covers: named("babel.config.json", ".babelrc", ".babelrc.json"),
  },
  {
    names: "renovate.json, .renovaterc.json",
    allows: "commentsAndTrailingCommas",
    source: "https://docs.renovatebot.com/configuration-options/",
    says: '"Renovate supports JSONC for .json files and any config files without file extension (e.g. .renovaterc)"; JSONC accepts comments and trailing commas',
    covers: named("renovate.json", ".renovaterc.json"),
  },
  {
    names: "every .json file below a .vscode folder, at any depth",
    allows: "commentsAndTrailingCommas",
    source:
      "https://code.visualstudio.com/docs/languages/json#_json-with-comments",
    says: '"This mode is used for the VS Code configuration files such as settings.json, tasks.json, or launch.json"; "you can use single line (//) as well as block comments"; "The mode also accepts trailing commas"',
    unconfirmed:
      "the page names settings.json, tasks.json and launch.json; it does not say that every other .json file of the folder is read in that mode",
    covers: below(".vscode"),
  },
  {
    names: "every .json file below a .devcontainer folder, at any depth",
    allows: "commentsAndTrailingCommas",
    source: "https://containers.dev/implementors/spec/",
    says: 'the dev container specification says the metadata is stored "in a JSON with Comments file called devcontainer.json"',
    unconfirmed:
      "the page names devcontainer.json only: that the other .json files of the folder are JSON with Comments, and that they take trailing commas, is the entry's judgement",
    covers: below(".devcontainer"),
  },
];

/**
 * isToolConfigFile says whether the name and the place of a file mark it as
 * the configuration file of some tool: the name starts with a dot or ends in
 * rc.json or .config.json, or a folder of the path has a name that starts
 * with a dot. artifacts.structured uses it for a file that the table leaves
 * strict: such a file may be read by a tool that accepts comments, so a
 * comment in it is a doubt and no proof of a defect.
 */
export function isToolConfigFile(rel: string): boolean {
  const name = base(rel);
  if (
    name.startsWith(".") ||
    name.endsWith("rc.json") ||
    name.endsWith(".config.json")
  ) {
    return true;
  }
  return dir(rel)
    .split("/")
    .some((part) => part.startsWith(".") && part !== ".");
}

/**
 * compilerOptionsSource is the reason for the one rule that reads a file's
 * content: a .json file with a top-level compilerOptions key is read by
 * TypeScript as a configuration file whatever its name (a shared base in
 * tsconfig/base.json, a file named by "extends"), so it may hold comments and
 * trailing commas. It applies to a file no entry covers.
 */
export const compilerOptionsSource = {
  source: "https://www.typescriptlang.org/tsconfig/#extends",
  says: 'a file named by "extends" has any name and is read with the JSON reader of tsconfig.json, which accepts comments and trailing commas; a .json file with a top-level compilerOptions key is such a file',
} as const;

/**
 * jsonFileEntryOf returns the entry that covers the file, or null when the
 * name alone leaves the file strict.
 */
export function jsonFileEntryOf(rel: string): JSONFileEntry | null {
  for (const e of jsonFileTable) {
    if (e.covers(rel)) {
      return e;
    }
  }
  return null;
}

/** jsonAllowsByName is what the table says about a file name alone. */
export function jsonAllowsByName(rel: string): JSONAllows {
  return jsonFileEntryOf(rel)?.allows ?? "strict";
}

const rawMap: Schema = {
  kind: "map",
  type: "map[string]json.RawMessage",
  elem: { kind: "raw" },
};

/**
 * hasTopLevelCompilerOptions says whether the file is, once its comments and
 * trailing commas are removed, a JSON object with the key compilerOptions.
 */
export function hasTopLevelCompilerOptions(data: Uint8Array): boolean {
  if (!Buffer.from(data).includes("compilerOptions")) {
    return false;
  }
  try {
    const top = unmarshalJSON(stripJSONC(data, true), rawMap);
    return top instanceof Map && top.has("compilerOptions");
  } catch {
    return false;
  }
}
