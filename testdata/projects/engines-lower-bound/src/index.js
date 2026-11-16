"use strict";

// process.features.typescript exists from Node 24.12; the package promises
// Node 22.
module.exports = function runsTypeScript() {
  return process.features.typescript;
};
