'use strict';

// Six helpers without JSDoc: under strict mode every parameter is an identifier
// of type any. ../../src/prices.js is this file without the six
// type-coverage ignore comments.
// type-coverage:ignore-next-line
function net(price) { return price; }
// type-coverage:ignore-next-line
function gross(price) { return price * 1.19; }
// type-coverage:ignore-next-line
function discount(price) { return price * 0.9; }
function shipping(weight) { return weight * 2; } // type-coverage:ignore-line
function deposit(price) { return price / 10; } // type-coverage:ignore-line
function rounded(price) { return Math.round(price); } // type-coverage:ignore-line

/**
 * @param {number} cents
 * @returns {string}
 */
function label(cents) {
  return (cents / 100).toFixed(2);
}

module.exports = { net, gross, discount, shipping, deposit, rounded, label };
