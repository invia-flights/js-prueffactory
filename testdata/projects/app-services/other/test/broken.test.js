'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

// This package names no compose service, so its Suite is never marked: the
// failure is a Gate.
test('subtracts', () => {
  assert.strictEqual(3 - 1, 1);
});
