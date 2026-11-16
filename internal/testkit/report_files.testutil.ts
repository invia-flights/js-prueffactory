// What a test asserts about the files of a report folder.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * assertValuesInNoReportFile walks every file of the report folder and fails
 * when one holds one of the values, in whatever bytes (the files are read as
 * Latin-1, so a binary file is searched too). It fails as well when the folder
 * holds fewer than two files, because then the Run wrote no Report and the
 * assertion would pass for nothing. It returns the number of files it read.
 */
export function assertValuesInNoReportFile(
  dir: string,
  values: readonly string[],
): number {
  let files = 0;
  const walk = (p: string): void => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, e.name);
      if (e.isDirectory()) {
        walk(q);
        continue;
      }
      files++;
      const data = readFileSync(q, "latin1");
      for (const v of values) {
        assert.ok(
          !data.includes(v),
          `${relative(dir, q)} holds ${v.slice(0, 12)}...`,
        );
      }
    }
  };
  walk(dir);
  assert.ok(files >= 2, `only ${String(files)} file(s) in the report folder`);
  return files;
}
