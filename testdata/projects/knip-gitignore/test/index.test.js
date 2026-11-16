'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const { double } = require('../src/index');

test('doubles a number', () => {
  assert.strictEqual(double(2), 4);
});
