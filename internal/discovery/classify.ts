import { ext, split } from "../gocompat/path.ts";
import { sortStrings, toLower, trim } from "../gocompat/strings.ts";

import type { FileClass } from "../resultset/types.ts";

// FileClass is the File class of a project file; its list of values is
// FileClasses of resultset/types.ts, which the schema's enum is checked against.
export type { FileClass };

export const Source: FileClass = "source";
export const TestCode: FileClass = "test_code";
export const TestData: FileClass = "test_data";
export const BuildOutput: FileClass = "build_output";
export const Documentation: FileClass = "documentation";

const testDataFolders = new Set([
  "fixtures",
  "__fixtures__",
  "testdata",
  "__mocks__",
]);
const buildOutputFolders = new Set(["dist", "build", "coverage"]);
const testCodeFolders = new Set(["test", "tests", "__tests__", "spec"]);
const documentationFolders = new Set(["docs", "doc"]);

// proseExtensions put a file into Documentation wherever it is.
const proseExtensions = new Set([
  ".md",
  ".mdx",
  ".markdown",
  ".rst",
  ".adoc",
  ".txt",
]);

/**
 * codeExtensions are the extensions of JavaScript and TypeScript files, the
 * one list that Discovery and the Checks that read source code share
 * (`quality.clones`, `quality.unused`, `quality.size`). Below a folder named
 * docs or doc they stay code, so that a runnable example is still linted and
 * type-checked.
 */
export const codeExtensions: ReadonlySet<string> = new Set([
  ".js",
  ".cjs",
  ".mjs",
  ".jsx",
  ".ts",
  ".cts",
  ".mts",
  ".tsx",
]);

// minifiedSuffixes are the endings that mark a minified file, which is Build
// output wherever it is.
const minifiedSuffixes = [".min.js", ".min.mjs", ".min.cjs"];

// Classifier gives the File class of a path relative to the project root
// (with "/" separators), knowing the folders of the project's packages.
//
// From the strongest: Test data, Build output, Documentation, Test code,
// Source code. Only folder names, the extension and the `.min.js`,
// `.min.mjs` and `.min.cjs` suffixes decide here. The files a discovered test
// runner loads become Test code later, and only when they are Source code:
// the probe never moves Documentation.
//
// Folder names are read without regard to case. The folders dist, build and
// coverage mean Build output only directly in a package's folder (the
// project's root folder counts as one, whether or not it has a package.json):
// `src/build/x.js` is Source code. The other folder names count at any depth.
//
// Documentation is a file with a prose extension (.md, .mdx, .markdown, .rst,
// .adoc, .txt) wherever it is, and any file below a folder named docs or doc
// that is not JavaScript or TypeScript. The extension is read without regard
// to case.
export class Classifier {
  private readonly packages: ReadonlySet<string>;
  // underBuild remembers, per folder, the build folder that sits directly in
  // a package's folder and holds it ("" when there is none). A folder is
  // worked out once, so a folder with many files, or a deep chain of folders,
  // costs one step per folder, not one per file and level.
  private readonly underBuild = new Map<string, string>();

  // packageFolders are the folders of the packages, relative to the project
  // root ("." for the root package). The set may grow while the Classifier is
  // used, as long as a folder is added before any path below it is asked for
  // (Discovery decides the packages in path order, so an enclosing folder
  // comes first).
  constructor(packageFolders: ReadonlySet<string> = new Set<string>()) {
    this.packages = packageFolders;
  }

  classify(rel: string): FileClass {
    const [dir, base] = split(rel);
    const folder = trimSlashes(dir);
    let data = false;
    let test = false;
    let docs = false;
    if (folder !== "") {
      for (const part of folder.split("/")) {
        const name = toLower(part);
        data ||= testDataFolders.has(name);
        test ||= testCodeFolders.has(name);
        docs ||= documentationFolders.has(name);
      }
    }
    if (data) return TestData;
    if (this.inBuildFolder(folder) || isMinified(base)) return BuildOutput;
    const extension = toLower(ext(base));
    if (
      proseExtensions.has(extension) ||
      (docs && !codeExtensions.has(extension))
    ) {
      return Documentation;
    }
    if (test) return TestCode;
    return Source;
  }

  // inBuildFolder says whether the folder (no trailing slash, "" for the
  // root) lies in dist, build or coverage directly in a package's folder.
  inBuildFolder(folder: string): boolean {
    return this.buildFolderOf(folder) !== "";
  }

  // buildFolderOf returns the build folder that holds the folder (the folder
  // itself when it is one), or "" when none does. It is the shortest path
  // that makes a file below it Build output.
  buildFolderOf(folder: string): string {
    const chain: string[] = [];
    let current = folder;
    let result = "";
    while (current !== "") {
      const known = this.underBuild.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      const slash = current.lastIndexOf("/");
      const name = toLower(current.slice(slash + 1));
      const parent = slash < 0 ? "" : current.slice(0, slash);
      if (
        buildOutputFolders.has(name) &&
        (parent === "" || this.packages.has(parent))
      ) {
        this.underBuild.set(current, current);
        result = current;
        break;
      }
      if (this.packages.has(current)) {
        this.underBuild.set(current, "");
        break;
      }
      chain.push(current);
      current = parent;
    }
    for (const c of chain) this.underBuild.set(c, result);
    return result;
  }
}

function isMinified(base: string): boolean {
  return minifiedSuffixes.some((suffix) => base.endsWith(suffix));
}

// classify returns the File class of a path as a project that has no package
// folder but the root would give it. Discovery uses a Classifier that knows
// the project's packages.
export function classify(rel: string): FileClass {
  return new Classifier().classify(rel);
}

function trimSlashes(s: string): string {
  return trim(s, "/");
}

// folderNames returns the folder names that put a file into a File class,
// sorted. Source code has none.
export function folderNames(fileClass: FileClass): string[] {
  let set: ReadonlySet<string>;
  switch (fileClass) {
    case TestData:
      set = testDataFolders;
      break;
    case BuildOutput:
      set = buildOutputFolders;
      break;
    case TestCode:
      set = testCodeFolders;
      break;
    case Documentation:
      set = documentationFolders;
      break;
    default:
      return [];
  }
  return sortStrings([...set]);
}
