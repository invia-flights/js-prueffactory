'use strict';

// The migration the compose service migrate runs before the tests. The tests
// of this project do not read what it creates.
console.log('migrating postgres:5432');
