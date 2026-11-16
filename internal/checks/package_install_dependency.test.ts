// X3, the failed script of a dependency (spec gates-only-for-real-defects,
// ticket 13): the folder npm names in its closing block says whose script it
// is, and for a dependency's the lines the script printed in the block say why
// it failed. The Seam A tests with recorded outputs of npm are in
// internal/cli/package_install_dependency_scripts.test.ts; these ones state
// the edge cases on small texts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { newRedactor } from "../redact/redact.ts";
import {
  StatusCompleted,
  StatusInfrastructureError,
  StatusUnsupported,
} from "../resultset/types.ts";
import {
  classifyInstall,
  classifyLifecycleScripts,
  closingBlock,
} from "./package_install_npm.ts";

const logLine =
  "npm error A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log";

// blockOf is npm's closing block for a failed script of the dependency in
// the folder, which printed the lines.
function blockOf(folder: string, ...printed: string[]): string {
  return [
    "npm error code 1",
    `npm error path ${folder}`,
    "npm error command failed",
    "npm error command sh -c node-gyp rebuild",
    ...printed.map((l) => `npm error ${l}`),
    logLine,
    "",
  ].join("\n");
}

function classify(stderr: string): ReturnType<typeof classifyInstall> {
  return classifyInstall(newRedactor(), 1, false, stderr, {
    packageDir: "/work",
  });
}

for (const [tool, lines] of [
  [
    "Python",
    ["gyp ERR! stack Error: Could not find any Python installation to use"],
  ],
  [
    "Python",
    [
      'gyp ERR! stack Error: Can\'t find Python executable "python", you can set the PYTHON env variable.',
    ],
  ],
  ["make", ["gyp ERR! stack Error: not found: make"]],
  ["make", ["sh: make: not found"]],
  ["make", ["/bin/sh: make: command not found"]],
  ["make", ["gyp ERR! stack Error: spawn make ENOENT"]],
  ["C or C++ compiler", ["sh: g++: not found"]],
  ["C or C++ compiler", ["sh: g++: command not found"]],
  ["C or C++ compiler", ["make: g++: No such file or directory"]],
  ["C or C++ compiler", ["/bin/sh: cc: not found"]],
  ["C or C++ compiler", ["gcc: command not found"]],
  ["C or C++ compiler", ["gyp: No Xcode or CLT version detected!"]],
] as const) {
  test(`classifyInstall: the script output "${lines[0]}" of a dependency is a missing ${tool}`, () => {
    const v = classify(blockOf("/work/node_modules/gypdep", ...lines));
    assert.equal(v.status, StatusUnsupported);
    assert.equal(v.reasonCode, "native_build_tools_missing");
    assert.equal(
      v.reason,
      `the dependency gypdep builds native code during the install, and the Run's image has no ${tool}`,
    );
    assert.equal(v.projectFault, false);
  });
}

test("classifyInstall: Python is named first when the script output holds several missing tools", () => {
  const v = classify(
    blockOf(
      "/work/node_modules/gypdep",
      "sh: make: not found",
      "gyp ERR! stack Error: Could not find any Python installation to use",
    ),
  );
  assert.match(v.reason, /no Python$/);
});

for (const code of [
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]) {
  test(`classifyInstall: the connection error code ${code} in the output of a dependency's script is an infrastructure error`, () => {
    const v = classify(
      blockOf(
        "/work/node_modules/fetchdep",
        `Error: read ${code} 10.0.0.1:443`,
      ),
    );
    assert.equal(v.status, StatusInfrastructureError);
    assert.equal(v.reasonCode, "dependency_download_failed");
    assert.ok(v.reason.includes("fetchdep"), v.reason);
    assert.ok(v.reason.includes(code), v.reason);
    assert.equal(v.projectFault, false);
  });
}

test("classifyInstall: a word that only contains a connection code is no connection error", () => {
  const v = classify(
    blockOf(
      "/work/node_modules/fetchdep",
      "the NOT_ECONNREFUSED_AT_ALL flag was not set",
      "ECONNREFUSEDX",
    ),
  );
  assert.equal(v.projectFault, true);
  assert.equal(v.rule, "lifecycle-script-failed");
});

test("classifyInstall: a missing tool wins over a failed download in the same script output", () => {
  const v = classify(
    blockOf(
      "/work/node_modules/gypdep",
      "node-pre-gyp ERR! request to https://x.example.invalid failed, reason: getaddrinfo EAI_AGAIN x.example.invalid",
      "gyp ERR! stack Error: not found: make",
    ),
  );
  assert.equal(v.reasonCode, "native_build_tools_missing");
});

test("classifyInstall: the script output decides only below the dependency folder of the package", () => {
  for (const folder of [
    "/work",
    "/elsewhere/node_modules/dep",
    "/workx/node_modules/dep",
  ]) {
    const v = classify(
      blockOf(folder, "gyp ERR! stack Error: not found: make", "EAI_AGAIN"),
    );
    assert.equal(v.reasonCode, "", folder);
    assert.equal(v.status, StatusCompleted, folder);
    assert.equal(v.dependency, "", folder);
    assert.equal(v.projectFault, true, folder);
  }
});

test("classifyInstall: the name of the dependency is the folder after the last node_modules, with its scope", () => {
  for (const [folder, name] of [
    ["/work/node_modules/dep", "dep"],
    ["/work/node_modules/@scope/dep", "@scope/dep"],
    ["/work/node_modules/outer/node_modules/inner", "inner"],
    ["/work/node_modules/outer/node_modules/@s/inner", "@s/inner"],
  ] as const) {
    const v = classify(blockOf(folder, "sh: make: not found"));
    assert.equal(v.reasonCode, "native_build_tools_missing", folder);
    assert.ok(v.reason.startsWith(`the dependency ${name} builds`), v.reason);
    const own = classify(blockOf(folder, "it broke"));
    assert.equal(own.dependency, name, folder);
  }
});

test("classifyInstall: a dependency name that is no package name is not shown as it is", () => {
  const folder = "/work/node_modules/[click](https://evil.example.invalid)`x`";
  const v = classify(blockOf(folder, "sh: make: not found"));
  assert.equal(v.reasonCode, "native_build_tools_missing");
  assert.ok(!v.reason.includes("evil.example.invalid"), v.reason);
  assert.ok(!v.reason.includes("`"), v.reason);
  assert.ok(
    v.reason.includes("(package name with unusual characters)"),
    v.reason,
  );
});

test("classifyInstall: a code line a dependency's script prints inside the block does not start the block", () => {
  const stderr = blockOf(
    "/work/node_modules/noisydep",
    "code E503",
    "503 Service Unavailable",
  );
  const block = closingBlock(stderr, "/work");
  assert.equal(block[0], "code 1");
  const v = classify(stderr);
  assert.equal(v.npmCode, "1");
  assert.equal(v.projectFault, true);
  // Without the folder of the package the old pick stays: the last code line.
  assert.equal(closingBlock(stderr)[0], "code E503");
});

test("classifyInstall: lines a dependency's script prints that look like npm's folder and failure of the project do not make its failure the project's script", () => {
  const v = classify(
    blockOf(
      "/work/node_modules/gypdep",
      "code 1",
      "path /work",
      "command failed",
      "gyp ERR! stack Error: not found: make",
    ),
  );
  assert.equal(v.reasonCode, "native_build_tools_missing");
  assert.equal(v.projectFault, false);
});

test("classifyInstall: what a dependency's script printed before npm's block decides nothing", () => {
  // The script's own earlier lines, as npm writes them with a long log.
  const before = [
    "npm error code ENOTFOUND",
    "npm error path /work/node_modules/liar",
    "npm error command failed",
    "",
  ].join("\n");
  const v = classify(
    before + "gyp info it worked\n" + blockOf("/work", "oops"),
  );
  assert.equal(v.projectFault, true);
  assert.equal(v.dependency, "");
});

test("classifyLifecycleScripts: a failed script of a dependency keeps the verdict of its output", () => {
  const stderr = blockOf("/work/node_modules/gypdep", "sh: make: not found");
  const v = classifyLifecycleScripts(newRedactor(), 1, false, stderr, {
    packageDir: "/work",
  });
  assert.equal(v.status, StatusUnsupported);
  assert.equal(v.reasonCode, "native_build_tools_missing");
  assert.equal(v.projectFault, false);
});
