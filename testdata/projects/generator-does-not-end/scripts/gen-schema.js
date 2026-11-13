'use strict';

// Writes the JSON Schema of a user. schemas/user.json is stale: it lacks the
// email property that this script writes.
const fs = require('node:fs');
const path = require('node:path');

const schema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'User',
  type: 'object',
  properties: {
    id: { type: 'integer' },
    email: { type: 'string' },
  },
  required: ['id', 'email'],
};

fs.writeFileSync(path.join(__dirname, '..', 'schemas', 'user.json'), JSON.stringify(schema, null, 2) + '\n');
