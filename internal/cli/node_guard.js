// The Node version guard: the one place that knows the oldest Node the tool
// runs on. bin/js-prueffactory.js calls it before it loads anything else, and
// cli.main calls it first, with the version it was given.
//
// Plain ES2015 with no imports, so that an old Node that can start the entry
// script can still parse it and gets a plain message instead of a syntax or
// loader error. node_guard.test.ts parses it as ES2015; keep it that way.

/** The oldest Node major the tool runs on. */
export var requiredNodeMajor = 24;

/**
 * checkNodeVersion writes the refusal to stderr and returns the exit code 3
 * when version, a Node version such as "22.9.0", is older than the required
 * major. It writes nothing and returns 0 for a new enough Node.
 * @param {string} version
 * @param {{ write(text: string): unknown }} stderr
 * @returns {number}
 */
export function checkNodeVersion(version, stderr) {
  if (Number(version.split(".")[0]) < requiredNodeMajor) {
    // Prettier puts a comma after the last argument of a long call, which
    // ES2015 does not allow; an array literal may end in one.
    var line = [
      "js-prueffactory: needs Node ",
      String(requiredNodeMajor),
      " or newer, this is Node ",
      version,
      "\n",
    ].join("");
    stderr.write(line);
    return 3;
  }
  return 0;
}
