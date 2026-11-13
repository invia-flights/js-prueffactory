'use strict';

/* global jQuery */

// jQuery is declared above and is no hit. window is declared nowhere: it is a
// browser global, and this tool judges Node code, so it is a hit.
function mark(element) {
  jQuery(element).addClass('marked');
  return window.name;
}

module.exports = { mark };
