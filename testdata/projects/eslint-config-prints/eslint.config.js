// The configuration prints a line while ESLint loads it, as many shared
// configurations do. The line lands on stdout, before ESLint's JSON result.
console.log('loading config');

module.exports = [
  {
    files: ['src/**/*.js'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { 'no-unused-vars': 'error' },
  },
];
