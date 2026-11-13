'use strict';

// Six helpers without JSDoc: under strict mode every parameter is an identifier
// of type any. ../commented/src/prices.js is this file with six
// type-coverage ignore comments added.
function net(price) { return price; }
function gross(price) { return price * 1.19; }
function discount(price) { return price * 0.9; }
function shipping(weight) { return weight * 2; }
function deposit(price) { return price / 10; }
function rounded(price) { return Math.round(price); }

/**
 * @param {number} cents
 * @returns {string}
 */
function label(cents) {
  return (cents / 100).toFixed(2);
}

module.exports = { net, gross, discount, shipping, deposit, rounded, label };
