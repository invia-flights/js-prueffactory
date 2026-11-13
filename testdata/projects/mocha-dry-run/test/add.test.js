'use strict';

const assert = require('node:assert');
const { add } = require('../src/index');

describe('add', () => {
  it('adds two numbers', () => {
    assert.strictEqual(add(1, 1), 2);
  });

  // With dry-run on, Mocha would report this test as passed without running it.
  it('fails when it runs', () => {
    assert.strictEqual(add(2, 3), 6);
  });
});
