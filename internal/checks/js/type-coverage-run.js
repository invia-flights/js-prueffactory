"use strict";
// Embedded helper of types.strictness: it starts type-coverage with the
// collection of its ignore comments switched off. The pinned type-coverage
// honours `// type-coverage:ignore-line` and `// type-coverage:ignore-next-line`
// and has no option that turns that off, so six comments in a file turn a Type
// coverage of 31.81 % into 95.65 % on the same code. A Benchmark must measure a
// file the same with and without them (the comments count as Suppressions in
// the Inventory instead).
//
// Usage: node type-coverage-run.js <list.json> <type-coverage script> [argument ...]
//
// The arguments are those of file-list-tool.js, which this helper hands over to
// once the core of the tool is patched: options, output and exit code stay
// those of type-coverage. The way it works is that the core of the tool
// (type-coverage-core, the package next to the tool script) reads the comments
// through collectIgnoreLines of its dist/ignore.js, and that function is
// replaced by one that finds none. The mechanism may change with a later
// version of the tool; the property is fixed. A tool whose core does not have
// that function stops here with exit code 2 and a message, and never measures
// with the comments on: that is how a bump of the tool shows up.

const path = require("node:path");

const tool = process.argv[3];

function stop(why) {
  process.stderr.write(
    "type-coverage-run: cannot switch off the ignore comments of type-coverage (" +
      why +
      ")\n",
  );
  process.exit(2);
}

if (typeof tool !== "string") {
  stop("no tool script given");
}
let ignore;
try {
  ignore = require(
    require.resolve("type-coverage-core/dist/ignore.js", {
      paths: [path.dirname(tool)],
    }),
  );
} catch (e) {
  stop(String((e && e.message) || e).split("\n")[0]);
}
if (typeof ignore.collectIgnoreLines !== "function") {
  stop("type-coverage-core has no collectIgnoreLines");
}
ignore.collectIgnoreLines = function () {
  return undefined;
};

require("./file-list-tool.js");
