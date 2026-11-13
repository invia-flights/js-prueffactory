// The tests of a module that imports itself (modules.cycles) share the test
// project `module-requires-itself` and the output of the pinned
// dependency-cruiser for it. src/service.js requires itself, src/ring/a.js and
// src/ring/b.js require each other, src/esm.mjs imports itself in ES module
// form and src/lib/index.js requires its own folder.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const project = join(
  import.meta.dirname,
  "..",
  "..",
  "testdata",
  "projects",
  "module-requires-itself",
);

/** selfImportPackage reads the files of the test project: path to text. */
export function selfImportPackage(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const e of readdirSync(project, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (e.isFile()) {
      const path = join(e.parentPath, e.name);
      files[relative(project, path)] = readFileSync(path, "utf8");
    }
  }
  return files;
}

/**
 * selfImportCruiseFile holds what js/depcruise.js printed with
 * dependency-cruiser 18.7.0 and the rules of the Check on the project. The
 * version is in the file's name: `modules_cycles.toolset.test.ts` runs the
 * helper again and fails when the pinned version prints something else.
 */
export const selfImportCruiseFile = join(
  import.meta.dirname,
  "testdata",
  "depcruise-18.7.0-self-import.json",
);

/** selfImportCruiseOutput is the text of that file. */
export function selfImportCruiseOutput(): string {
  return readFileSync(selfImportCruiseFile, "utf8");
}
