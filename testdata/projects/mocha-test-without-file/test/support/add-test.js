'use strict';

// A root hook plugin. Mocha runs the hook while the Suite runs, and the test
// it adds to the root suite was not loaded from a test file, so Mocha's
// reporters see it without a file.
const { Test } = require('mocha');

exports.mochaHooks = {
  beforeAll() {
    this.test.parent.addTest(new Test('added by a root hook', () => {}));
  },
};
