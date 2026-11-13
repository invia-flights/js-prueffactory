'use strict';

// A script that only a developer runs: nothing the service starts reaches it.
const mocha = require('mocha');

console.log('tooling with', typeof mocha);
