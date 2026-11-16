// A generated lockfile of many entries for the tests of the lockfile Checks.

/** bigLockfile is a lockfile as npm writes it, two spaces and one block per entry, with count entries. */
export function bigLockfile(
  count: number,
  entry: (i: number) => Record<string, unknown> = (i) => ({
    version: "1.0.0",
    resolved: `https://registry.npmjs.org/p${String(i)}/-/p${String(i)}-1.0.0.tgz`,
    license: "MIT",
  }),
): string {
  const packages: Record<string, unknown> = {
    "": { name: "big", version: "1.0.0" },
  };
  for (let i = 0; i < count; i++) {
    packages[`node_modules/p${String(i)}`] = entry(i);
  }
  return JSON.stringify(
    {
      name: "big",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages,
    },
    null,
    2,
  );
}
