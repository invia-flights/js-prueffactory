#!/usr/bin/env node
// The js-prueffactory command. A Node too old for the tool still runs this
// file and the guard it imports, both plain JavaScript, and gets a plain
// message instead of a loader or syntax error. The guard is the one that
// cli.main uses too.
import { checkNodeVersion } from "../internal/cli/node_guard.js";

const refused = checkNodeVersion(process.versions.node, process.stderr);
if (refused !== 0) {
  process.exitCode = refused;
} else {
  await import("../cmd/js-prueffactory/main.ts");
}
