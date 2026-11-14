'use strict';

const mocha = require('mocha');

module.exports = function plugin() {
  return typeof mocha;
};
