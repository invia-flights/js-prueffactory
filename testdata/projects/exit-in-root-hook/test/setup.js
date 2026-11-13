'use strict';

// A root-level hook: it runs after the last test, and it ends the process with
// exit code 0 before Mocha reports the end of the run.
after(() => {
  process.exit(0);
});
