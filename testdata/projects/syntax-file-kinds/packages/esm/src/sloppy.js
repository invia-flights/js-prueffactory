// Valid in a CommonJS file. In a package with "type": "module" the file is a
// module, modules are strict, and a with statement is a syntax error.
with (Math) {
  console.log(PI);
}
