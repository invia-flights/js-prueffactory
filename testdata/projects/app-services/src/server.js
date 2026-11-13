'use strict';

const http = require('node:http');

http.createServer((req, res) => res.end('ok')).listen(3000);
