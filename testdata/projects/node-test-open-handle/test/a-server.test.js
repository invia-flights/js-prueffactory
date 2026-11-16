'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { start } = require('../src/server');

describe('server', () => {
  it('answers on a free port', async () => {
    const server = await start();
    assert.ok(server.address().port > 0);
    // The server is never closed: after the last test the process of this
    // file keeps running, and node --test waits for it.
  });
});
