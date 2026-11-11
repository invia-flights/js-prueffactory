// The configuration reads a settings file that the project does not have.
const settings = require('./config/settings.json');

module.exports = [{ files: ['**/*.js'], rules: settings.rules }];
