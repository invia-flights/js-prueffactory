// The one ESLint configuration of the project, for every package below it.
module.exports = [
  {
    files: ['**/*.js'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { 'no-unused-vars': 'error' },
  },
];
