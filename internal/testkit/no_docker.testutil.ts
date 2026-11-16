// The one environment for a call of `main` that must not reach Docker.
import { join } from "node:path";
import type { TestContext } from "node:test";

import { tempDir } from "./fs.testutil.ts";

/**
 * noDocker is an environment in which a Docker lookup fails (the PATH is an
 * empty folder), so a command that succeeds in it never contacted Docker. It
 * has a temporary folder and a state folder of its own, plus the extra
 * variables, which win.
 */
export function noDocker(
  t: TestContext,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: tempDir(t),
    TMPDIR: tempDir(t),
    XDG_STATE_HOME: join(tempDir(t), "state"),
    ...extra,
  };
}
