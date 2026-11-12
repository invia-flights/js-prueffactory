"use strict";
// Embedded helper of the Checks that run a command line tool of the toolset
// on a long list of project files (modules.cycles, types.strictness,
// lint.typed). The list does not travel on a command line, whose length the
// system limits: it is a file in the container's /jspf, and this script starts
// the tool in its own process, with the names of the list appended to the tool's
// own arguments, as the tool would read them from its command line.
//
// Usage: node file-list-tool.js <list.json> <tool script> [argument ...]
//
// The list is a JSON array of strings and holds paths only. The names come from
// the project, so the caller passes them with a prefix such as "./" and after
// `--`, exactly as it would on a command line: nothing here reads a name as an
// option. The tool is a script of the toolset (an .mjs file is loaded as an
// ES module); it sets its own exit code.

const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

const [listFile, tool, ...leading] = process.argv.slice(2);
let files;
try {
  files = JSON.parse(fs.readFileSync(listFile, "utf8"));
} catch {
  files = null;
}
if (!Array.isArray(files) || files.some((f) => typeof f !== "string")) {
  process.stderr.write(
    "file-list-tool: " + listFile + " is not a list of file names\n",
  );
  process.exit(2);
}

// The tool reads process.argv, as it does when a shell started it.
process.argv = [process.argv[0], tool, ...leading, ...files];

if (tool.endsWith(".mjs")) {
  import(pathToFileURL(tool).href).catch((e) => {
    process.stderr.write(String((e && e.stack) || e) + "\n");
    process.exitCode = 1;
  });
} else {
  require(tool);
}
