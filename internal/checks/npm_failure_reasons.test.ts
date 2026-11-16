// The reasons of deps.tree (npm_ls_failed) and sbom.generate (npm_sbom_failed)
// quote the end of npm's stderr. npm's "npm error path <folder>" line only
// repeats the folder that npm ran in, so the reason leaves it out and keeps the
// error code and the line that says what went wrong.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runInPackage } from "./unreadable_output.testutil.ts";

const lock = JSON.stringify({
  name: "x",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: { "": { name: "x", version: "1.0.0" } },
});
const pkg = {
  "package.json": '{"name":"x","version":"1.0.0"}',
  "package-lock.json": lock,
};

const stderr = [
  "npm error code E404",
  "npm error path /scan/work-folder",
  "npm error 404 Not Found - GET https://registry.example.test/zzz",
  "npm ERR! path /scan/work-folder",
  "",
].join("\n");

for (const [check, code] of [
  ["deps.tree", "npm_ls_failed"],
  ["sbom.generate", "npm_sbom_failed"],
] as const) {
  test(`${check}: a failed npm names the cause and not the folder it ran in`, async (t) => {
    const res = await runInPackage(t, check, pkg, () => ({
      exitCode: 127,
      stderr,
    }));
    assert.equal(res.reasonCode, code);
    const reason = res.reason ?? "";
    assert.match(reason, /E404/);
    assert.match(reason, /404 Not Found/);
    assert.doesNotMatch(reason, /path/);
    assert.doesNotMatch(reason, /work-folder/);
  });
}
