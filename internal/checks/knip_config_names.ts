// The file names Knip reads its configuration from. The list is the pinned
// Knip's own (`KNIP_CONFIG_LOCATIONS` in its constants.js, Knip 6.43.0), in the
// order Knip tries them: the first file that exists in the package folder is
// the config. A "knip" key in package.json is the other source.

/** knipConfigNames are the config files of Knip in the package folder, in Knip's order. */
export const knipConfigNames: readonly string[] = [
  "knip.json",
  "knip.jsonc",
  ".knip.json",
  ".knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.config.ts",
  "knip.config.js",
];

/** isKnipConfigName says whether a file name is one that Knip reads as its config. */
export function isKnipConfigName(name: string): boolean {
  return knipConfigNames.includes(name);
}
