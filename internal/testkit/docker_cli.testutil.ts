// A listing of the real Docker CLI, for tests that need a daemon.
import { execFileSync } from "node:child_process";

/**
 * dockerLines runs the real `docker` with the arguments and returns the lines
 * of its output, trimmed and without the empty ones.
 */
export function dockerLines(...args: string[]): string[] {
  return execFileSync("docker", args, { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}
