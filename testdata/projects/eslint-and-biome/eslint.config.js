// ESLint lints src/eslint-only.js; Biome lints src/biome-only.js (biome.json).
module.exports = [
  {
    files: ['src/eslint-only.js'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { 'no-unused-vars': 'error' },
  },
];
