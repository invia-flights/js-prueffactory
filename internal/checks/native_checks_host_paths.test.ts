// No reason, message or Limitation of a Report names a path of the machine
// that ran the tool (spec "secrets-and-containment", finding P19). Every native
// Check (a Check that starts no container) runs on projects inside a temporary
// folder, once as they are and once with their files gone after discovery, so
// that every read fails. Where the tool keeps its Snapshot is the host's
// business, and a Report that is shared must not give it away.
import assert from "node:assert/strict";
import { cpSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { discover, type Project } from "../discovery/discovery.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { implementedIDs } from "./catalog.ts";
import { implementation } from "./check.ts";
import "./all.ts";
import { Input, type Result } from "./input.ts";

const projects = join(import.meta.dirname, "..", "..", "testdata", "projects");

/** texts are every reason, message and Limitation message of a Result. */
function texts(res: Result): string[] {
  return [
    res.reason ?? "",
    ...(res.limitations ?? []).flatMap((l) => [l.message, l.path ?? ""]),
    ...(res.findings ?? []).flatMap((f) => [f.title, f.message]),
  ];
}

interface Case {
  name: string;
  /** make writes the project into a new folder and returns the folder. */
  make: (t: TestContext) => string;
}

function fromTestdata(name: string): Case {
  return {
    name,
    make: (t) => {
      const root = join(tempDir(t), name);
      cpSync(join(projects, name), root, {
        recursive: true,
        verbatimSymlinks: true,
      });
      return root;
    },
  };
}

const cases: Case[] = [
  ...[
    "broken-structured-files",
    "ci-files",
    "repository-files",
    "lockfile-problems",
    "openapi-beyond-spec",
    "typed-js",
    "suppressions",
    "quality-signals",
    "missing-service",
    "valkey-service",
  ].map(fromTestdata),
  {
    name: "a compose file that is not YAML and a variable image",
    make: (t) => {
      const root = tempDir(t);
      writeFiles(root, {
        "package.json": '{"name":"x","version":"1.0.0"}\n',
        "index.js": "module.exports = 1;\n",
        "compose.yml": "services: [this is: not valid",
        "compose.override.yml":
          "services:\n  db:\n    image: ${DB_IMAGE}\n  cache:\n    image: redis:7\n",
        "data/a.json": "{}\n",
        "ci/pipeline.yaml": "a: [\n",
      });
      return root;
    },
  },
];

/** removeFiles deletes every file below dir, but keeps the folders. */
function removeFiles(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      removeFiles(p);
    } else {
      rmSync(p);
    }
  }
}

async function nativeResults(
  root: string,
  proj: Project,
): Promise<[string, Result][]> {
  const out: [string, Result][] = [];
  for (const id of implementedIDs()) {
    const check = implementation(id);
    if (check === undefined) continue;
    for (const context of proj.contexts) {
      if ((check.images?.(context) ?? []).length > 0) continue;
      const [applicability] = check.applicability(proj, context);
      if (applicability === "not_applicable") continue;
      const input = new Input({
        project: proj,
        context,
        originalPath: root,
        snapshotDir: root,
      });
      try {
        out.push([
          `${id} in ${context.id}`,
          await check.run(new AbortController().signal, input),
        ]);
      } catch {
        // A Check that needs the shared state of a whole Run is not native
        // enough for this test; the engine reports its failure as an error.
      }
    }
  }
  return out;
}

for (const c of cases) {
  for (const state of ["as it is", "with its files gone after discovery"]) {
    test(`native Checks on ${c.name}, ${state}, show no path of the host`, async (t) => {
      const root = c.make(t);
      const proj = discover(root);
      if (state !== "as it is") {
        removeFiles(root);
      }
      const results = await nativeResults(root, proj);
      assert.ok(results.length >= 2, "few Checks ran");
      const parent = join(root, "..");
      const leaks: string[] = [];
      for (const [which, res] of results) {
        for (const text of texts(res)) {
          if (text.includes(root) || text.includes(parent)) {
            leaks.push(`${which}: ${text}`);
          }
        }
      }
      assert.deepEqual(leaks, []);
    });
  }
}
