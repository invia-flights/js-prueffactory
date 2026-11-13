'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const { add } = require('../src/index');

// What a file system mock such as mock-fs does for the length of a test: every
// write of the process, whoever makes it, fails until the mock is restored.
const real = {
  writeSync: fs.writeSync,
  writeFileSync: fs.writeFileSync,
  appendFileSync: fs.appendFileSync,
};

function refuse() {
  throw Object.assign(new Error('EBADF: bad file descriptor, write'), {
    code: 'EBADF',
  });
}

describe('add with a mocked file system', () => {
  beforeEach(() => {
    fs.writeSync = refuse;
    fs.writeFileSync = refuse;
    fs.appendFileSync = refuse;
  });

  afterEach(() => {
    Object.assign(fs, real);
  });

  it('adds two numbers', () => {
    assert.strictEqual(add(2, 3), 5);
  });

  it('adds negative numbers', () => {
    // Fails on purpose, while the mock is active: -1 + -1 is -2.
    assert.strictEqual(add(-1, -1), 2);
  });
});
