'use strict';

const assert = require('node:assert');

// The env file next to this test names the database as a host, so the Suite
// may use the Service postgres. The test fails for a reason of its own.
describe('add', function () {
  it('adds two numbers', () => {
    assert.strictEqual(1 + 1, 3);
  });
});
