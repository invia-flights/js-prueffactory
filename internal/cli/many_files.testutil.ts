// Projects with many files, for the tests that show Discovery and the target
// scan react to an interrupt while they work (spec 15, ticket 09).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * writeManyFiles writes a project folder named `demo` below root with a
 * package.json, a script that runs the project's tests and `count` small
 * files in folders of 200: mostly JavaScript, a test file now and then, and a
 * JSON file for every twentieth. It returns the project folder.
 */
export function writeManyFiles(root: string, count: number): string {
  const dir = join(root, "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    '{"name":"demo","version":"1.0.0","scripts":{"test":"node --test"}}\n',
  );
  const perFolder = 200;
  for (let d = 0; d * perFolder < count; d++) {
    const folder = join(dir, "src", `d${String(d)}`);
    mkdirSync(folder, { recursive: true });
    for (let f = 0; f < perFolder && d * perFolder + f < count; f++) {
      const json = f % 20 === 0;
      const test = f % 7 === 0 ? ".test" : "";
      const name = `f${String(f)}${json ? "" : test}${json ? ".json" : ".js"}`;
      writeFileSync(
        join(folder, name),
        json ? "{}\n" : "export const answer = 42;\n",
      );
    }
  }
  return dir;
}

/**
 * writeManyYAMLFiles writes a project folder named `demo` below root with a
 * package.json and `count` YAML files of about `bytesEach` bytes: plain
 * mappings that parse, so that each file costs the index a real parse.
 */
export function writeManyYAMLFiles(
  root: string,
  count: number,
  bytesEach: number,
): string {
  const dir = join(root, "demo");
  const folder = join(dir, "conf");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"demo"}\n');
  const line = (i: number, k: number): string =>
    `key${String(i)}_${String(k)}: a value of about this length, ${String(k)}\n`;
  for (let i = 0; i < count; i++) {
    let text = "";
    for (let k = 0; text.length < bytesEach; k++) {
      text += line(i, k);
    }
    writeFileSync(join(folder, `f${String(i)}.yaml`), text);
  }
  return dir;
}

/**
 * writeManyPackages writes a project folder named `demo` below root with
 * `count` packages that each run their tests with `node --test` and have one
 * test file. Discovery works on every package, and a project of 1,500 of them
 * keeps it busy for seconds.
 */
export function writeManyPackages(root: string, count: number): string {
  const dir = join(root, "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"root"}\n');
  for (let i = 0; i < count; i++) {
    const folder = join(dir, `p${String(i)}`);
    mkdirSync(join(folder, "test"), { recursive: true });
    writeFileSync(
      join(folder, "package.json"),
      `{"name":"p${String(i)}","scripts":{"test":"node --test"}}\n`,
    );
    writeFileSync(join(folder, "test", "a.test.js"), "");
  }
  return dir;
}
