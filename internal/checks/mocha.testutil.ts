// Fast tests that run the helpers of the Mocha runner (js/mocha-reporter.js and
// js/mocha-probe.js) with the real Mocha, which is a development dependency of
// the repository (spec 23, ticket 05). The Docker tests run them in the Mocha
// majors a project may have; these tests run the newest one and need no
// daemon.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** mochaDir is the folder of the installed mocha package. */
export const mochaDir = fileURLToPath(
  new URL("../../node_modules/mocha", import.meta.url),
);

/** mochaBin is the program `mocha` starts. */
export const mochaBin = fileURLToPath(
  new URL("../../node_modules/mocha/bin/mocha.js", import.meta.url),
);

/** mochaVersion is the version of the installed Mocha. */
export const mochaVersion = (
  JSON.parse(readFileSync(mochaDir + "/package.json", "utf8")) as {
    version: string;
  }
).version;

/** mochaReporterSource and mochaProbeSource are the helpers as they are in the repository. */
export const mochaReporterSource = readFileSync(
  new URL("js/mocha-reporter.js", import.meta.url),
);
export const mochaProbeSource = readFileSync(
  new URL("js/mocha-probe.js", import.meta.url),
);

/** Ran is what a child process left. */
export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * runNode runs a program with the host's Node in the folder, with the given
 * environment and nothing else but PATH. The bound is generous: other tests
 * run at the same time.
 */
export function runNode(
  cwd: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Ran {
  const r = spawnSync(process.execPath, args, {
    cwd,
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 128 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
