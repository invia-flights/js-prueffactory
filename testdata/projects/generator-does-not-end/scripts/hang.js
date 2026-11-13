'use strict';

// A generator that never ends: it waits for a server that does not answer, and
// the timer keeps the process alive. The Run stops it at its time limit.
setInterval(() => {}, 1000);
