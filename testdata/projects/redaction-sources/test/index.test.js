'use strict';

const assert = require('node:assert');
const { it } = require('node:test');
const { add } = require('../src/index');

it('adds two numbers', () => {
  assert.strictEqual(add(2, 3), 5);
});
