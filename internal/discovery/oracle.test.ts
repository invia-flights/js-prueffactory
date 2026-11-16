// Discovery finds what the Go build found: for every project under
// testdata/projects/, for inline projects with the awkward cases, and for
// the script tables of the Go tests. The expected results were recorded from
// the frozen Go build (testdata/go-oracle.json, generator beside it).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { tempFolder } from "./discovery.testutil.ts";
import { goClass } from "./goclasses.testutil.ts";
import {
  discover,
  type File,
  type NotStarted,
  type Project,
  resolveTestScript,
  type TestSetup,
  type Unsupported,
} from "./discovery.ts";

const repo = path.resolve(import.meta.dirname, "../..");

interface Oracle {
  projects: {
    name: string;
    files?: Record<string, string>;
    result: unknown;
  }[];
  scripts: { scripts: Record<string, string>; result: unknown }[];
}

const oracle = JSON.parse(
  readFileSync(
    path.join(import.meta.dirname, "testdata/go-oracle.json"),
    "utf8",
  ),
) as Oracle;

function pairs(m: ReadonlyMap<string, string> | null): string[][] | null {
  if (m === null) return null;
  return [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function unsupported(u: Unsupported | NotStarted | null): unknown {
  return u === null ? null : { code: u.code, reason: u.reason };
}

function dumpTests(t: TestSetup | null): unknown {
  if (t === null) return null;
  return {
    script: t.script,
    suites: t.suites.map((s) => ({
      runner: s.runner,
      args: s.args,
      // Go's nil map for a suite without variables.
      env: s.env.size === 0 ? null : pairs(s.env),
      dropped: s.dropped,
      origin: s.origin,
    })),
    unsupported: unsupported(t.unsupported),
    leftOut: t.leftOut.map((l) => [l.step, l.script]),
  };
}

// The Go build knew no Documentation class, so a file reads as the class it
// gave it.
function dumpFiles(files: readonly File[]): unknown {
  return files.map((f) => [f.path, f.packageRel, goClass(f), f.contextID]);
}

function dumpProject(p: Project): unknown {
  return {
    packages: p.packages.map((pkg) => ({
      path: pkg.path,
      contextID: pkg.contextID,
      buildStepReason: pkg.buildStepReason,
      npmLockfile: pkg.npmLockfile,
      manager: pkg.manager,
      installUnsupported: unsupported(pkg.installUnsupported),
      nodeChoice: {
        version: pkg.nodeChoice.version,
        source: pkg.nodeChoice.source,
        variant: pkg.nodeChoice.variant,
        notChecked: pkg.nodeChoice.notChecked,
        unsupported: unsupported(pkg.nodeChoice.unsupported),
      },
      tests: dumpTests(pkg.tests),
      mochaDependency: pkg.mochaDependency,
      usesMocha: pkg.usesMocha(),
      generatorScripts: pkg.generatorScripts.map((g) => ({
        name: g.name,
        env: g.env.size === 0 ? null : pairs(g.env),
        file: g.file,
        args: g.args,
      })),
      serviceRefs: pkg.serviceRefs.map((r) => ({
        service: r.service,
        file: r.file,
        line: r.line,
      })),
      files: dumpFiles(pkg.files),
    })),
    contexts: p.contexts.map((c) => ({
      id: c.id,
      kind: c.kind,
      path: c.path,
      node: c.node,
      npm_version: c.npm_version,
      tools: c.tools,
      limits: c.limits,
    })),
    files: dumpFiles(p.files),
    services: p.services.map((s) => ({
      name: s.name,
      file: s.file,
      declared: s.declared,
      family: s.family,
      notStarted: unsupported(s.notStarted),
      env: pairs(s.env),
      unresolved: s.unresolved,
      versionDiffers: s.versionDiffers,
    })),
    dotEnv: pairs(p.dotEnv),
    composeProblems: p.composeProblems.map((pr) => [pr.path, pr.reason]),
  };
}

interface Contexted {
  contexts: { node: { image: string; image_digest: string } | null }[];
}

// The Node image of a Context is a pinned value of the toolset table, which a
// bump of the table moves (spec 23, finding D13). The test states it itself:
// the image is the digest of the Go build's `node@<digest>` form. It keeps
// comparing every other field of the Context with the recorded answer, and
// the recorded digests stay in the oracle as they were.
function withoutPinnedImages(project: unknown): unknown {
  const p = structuredClone(project) as Contexted;
  for (const c of p.contexts) {
    if (c.node === null) continue;
    assert.match(c.node.image_digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(c.node.image, "node@" + c.node.image_digest);
    c.node.image = "node@<digest>";
    c.node.image_digest = "<digest>";
  }
  return p;
}

interface Noted {
  packages: { nodeChoice: { notChecked: string[] } }[];
  contexts: { node: { not_checked_versions: string[] } | null }[];
}

// The text of a declaration that the tool did not understand is shown only
// when it is a version range or an alias (spec 21, review fix 4; the Go build
// showed any text with every character beyond ASCII as "?"). The test states
// it itself, in discovery/nodeversion.test.ts. It keeps comparing every other
// note and the rest of the answer, and the recorded texts stay in the oracle
// as they were.
function withoutNotUnderstoodText(project: unknown): unknown {
  const p = structuredClone(project) as Noted;
  const hide = (notes: string[]): string[] =>
    notes.map((n) =>
      n.replace(/^.* (\([^()]*, not understood\))$/s, "<text> $1"),
    );
  for (const pkg of p.packages) {
    pkg.nodeChoice.notChecked = hide(pkg.nodeChoice.notChecked);
  }
  for (const c of p.contexts) {
    if (c.node !== null) {
      c.node.not_checked_versions = hide(c.node.not_checked_versions);
    }
  }
  return p;
}

function comparable(project: unknown): unknown {
  return withoutNotUnderstoodText(withoutPinnedImages(project));
}

interface WithTests {
  packages: { path: string; tests: unknown; usesMocha: boolean }[];
}

// The Go build read a package.json with a byte order mark as no manifest, so
// the package "packages/n" of the project below had no test script. Spec 19
// (G6, ticket 01) changes this on purpose: one reader removes the byte order
// mark, as npm does, so the package has its Mocha Suite. The test states
// that answer itself, here and in cli/list_checks_manifest.test.ts, and
// keeps comparing every other field of the project with the recorded answer.
const bomProject = "test scripts and mocha configs";
const bomPackage = "packages/n";

function withoutBOMManifestAnswer(project: unknown, read: boolean): unknown {
  const p = structuredClone(project) as WithTests;
  for (const pkg of p.packages) {
    if (pkg.path !== bomPackage) continue;
    if (read) {
      assert.equal(pkg.usesMocha, true);
      assert.deepEqual(dumpedSuites(pkg.tests), [["scripts.test", "mocha"]]);
    }
    pkg.tests = "<stated by the test>";
    pkg.usesMocha = false;
  }
  return p;
}

// The Go build quoted the whole test script in the reason of a refused step.
// Spec 22 (finding G8, ticket 18) changes this on purpose: the reason quotes
// the refused step alone. The test states that answer itself, here and in
// cli/list_checks_suites.test.ts, and keeps comparing every other field of the
// project with the recorded answer.
const chainProject = "testdata/projects/npm-run-chain-unsupported";
const chainPackage = "packages/shell-step";

function withoutQuotedScript(project: unknown, stated: boolean): unknown {
  const p = structuredClone(project) as {
    packages: { path: string; tests: { unsupported: { reason: string } } }[];
  };
  for (const pkg of p.packages) {
    if (pkg.path !== chainPackage) continue;
    const reason = pkg.tests.unsupported.reason;
    if (stated) {
      assert.ok(
        reason.startsWith(
          "the step `./scripts/integration.sh` of the test script is not a test runner command",
        ),
        reason,
      );
    } else {
      assert.ok(
        reason.startsWith(
          "the step `./scripts/integration.sh` of the test script `npm run test:unit && ./scripts/integration.sh` is not a test runner command",
        ),
        reason,
      );
    }
    pkg.tests.unsupported.reason = "<stated by the test>";
  }
  return p;
}

function dumpedSuites(t: unknown): unknown {
  return (t as { suites: { origin: string; runner: string }[] }).suites.map(
    (s) => [s.origin, s.runner],
  );
}

for (const c of oracle.projects) {
  test(`discovery agrees with Go: ${c.name}`, () => {
    let root: string;
    if (c.files) {
      root = tempFolder();
      for (const [rel, content] of Object.entries(c.files)) {
        const p = path.join(root, rel);
        mkdirSync(path.dirname(p), { recursive: true });
        writeFileSync(p, Buffer.from(content, "base64"));
      }
    } else {
      root = path.join(repo, c.name);
    }
    const got = dumpProject(discover(root));
    if (c.name === bomProject) {
      assert.deepEqual(
        comparable(withoutBOMManifestAnswer(got, true)),
        comparable(withoutBOMManifestAnswer(c.result, false)),
      );
      return;
    }
    if (c.name === chainProject) {
      assert.deepEqual(
        comparable(withoutQuotedScript(got, true)),
        comparable(withoutQuotedScript(c.result, false)),
      );
      return;
    }
    assert.deepEqual(comparable(got), comparable(c.result));
  });
}

for (const c of oracle.scripts) {
  test(`resolveTestScript agrees with Go: ${JSON.stringify(c.scripts)}`, () => {
    assert.deepEqual(
      dumpTests(resolveTestScript(new Map(Object.entries(c.scripts)))),
      c.result,
    );
  });
}
