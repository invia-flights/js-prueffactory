'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');

// The runner holds back the results of a file behind one whose process is
// still running; they must be in the Report all the same.
describe('numbers', () => {
  it('adds', () => {
    assert.strictEqual(2 + 3, 5);
  });

  it('multiplies', () => {
    assert.strictEqual(2 * 3, 6);
  });
});
