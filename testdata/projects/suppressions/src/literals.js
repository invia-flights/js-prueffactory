// biome-ignore-end lint/suspicious/noExplicitAny
const a = "// eslint-disable-line";
const b = `
// @ts-ignore
nosemgrep` + `${"// @ts-nocheck"}`;
const c = /\/\/ c8 ignore next/;
