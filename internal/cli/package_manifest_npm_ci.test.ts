// Seam A with the stand-in docker: package.manifest judges a lockfile as `npm ci`
// does (spec 18, X1). A dependency is missing only when the lockfile installs
// nothing for it, and a specifier mismatches only when the locked version does
// not satisfy the range. Every test states a small project and asserts on the
// Report and the exit code. A Run needs a `docker` program also for a native
// Check, so each goes through the stand-in; no container is ever created.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import { writeTree } from "../checks/checks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import {
  findingsOf,
  full,
  type Finding,
  type Full,
} from "./suites.testutil.ts";

const manifestID = "package.manifest";

type Section = "dependencies" | "devDependencies" | "optionalDependencies";

interface Spec {
  /** section is where package.json declares the dependency. */
  section?: Section;
  /** wanted is the specifier in package.json. */
  wanted: string;
  /** recorded is the specifier the lockfile's root entry records; null records none. */
  recorded?: string | null;
  /** locked is the version at node_modules/<name>; null installs nothing. */
  locked: string | null;
  /** lockedName is the `name` of the locked entry, as npm writes it for an alias. */
  lockedName?: string;
}

// project is package.json and package-lock.json for one dependency "dep",
// next to a second one, "other", that is in order.
function project(s: Spec): Record<string, string> {
  const section = s.section ?? "dependencies";
  const recorded = s.recorded === undefined ? s.wanted : s.recorded;
  const rootSection: Record<string, string> = { other: "^1.0.0" };
  if (recorded !== null) rootSection.dep = recorded;
  const packages: Record<string, unknown> = {
    "": {
      name: "app",
      version: "1.0.0",
      [section]: rootSection,
    },
    "node_modules/other": { version: "1.0.3" },
  };
  if (s.locked !== null) {
    packages["node_modules/dep"] =
      s.lockedName === undefined
        ? { version: s.locked }
        : { name: s.lockedName, version: s.locked };
  }
  return {
    "package.json": JSON.stringify({
      name: "app",
      version: "1.0.0",
      [section]: { other: "^1.0.0", dep: s.wanted },
    }),
    "package-lock.json": JSON.stringify({
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages,
    }),
  };
}

async function manifestRun(
  t: TestContext,
  files: Record<string, string>,
): Promise<{
  code: number;
  findings: Finding[];
  limitations: Full["limitations"];
  stderr: string;
}> {
  const dir = writeTree(t, files);
  const r = await standInRun(t, ["test", dir, "--only", manifestID]);
  const s = full(r);
  return {
    code: r.code,
    findings: findingsOf(s, manifestID),
    limitations: s.limitations,
    stderr: r.stderr,
  };
}

function lockfileFindings(findings: Finding[]): Finding[] {
  return findings.filter((f) => (f.rule_id ?? "").startsWith("lockfile-"));
}

describe("a lockfile that npm ci accepts is no Gate", () => {
  test("a range raised to one the locked version still satisfies", async (t) => {
    // The lockfile's root entry still records ^1.0.0; 1.5.0 satisfies ^1.2.0.
    const r = await manifestRun(
      t,
      project({ wanted: "^1.2.0", recorded: "^1.0.0", locked: "1.5.0" }),
    );
    assert.deepEqual(r.findings, [], r.stderr);
    assert.equal(r.code, 0, r.stderr);
  });

  test("a direct dependency the lockfile installs at top level for another package", async (t) => {
    // The root entry does not record "dep", but node_modules/dep is installed.
    const r = await manifestRun(
      t,
      project({ wanted: "^1.2.0", recorded: null, locked: "1.5.0" }),
    );
    assert.deepEqual(r.findings, [], r.stderr);
    assert.equal(r.code, 0, r.stderr);
  });
});

describe("a locked version that does not satisfy the range is a Gate", () => {
  test("the message holds the range, the locked version and the refusal", async (t) => {
    const r = await manifestRun(
      t,
      project({ wanted: "^2.0.0", recorded: "^1.0.0", locked: "1.5.0" }),
    );
    assert.equal(r.code, 1, r.stderr);
    const got = lockfileFindings(r.findings);
    assert.equal(got.length, 1, JSON.stringify(r.findings));
    const f = got[0];
    assert.ok(f !== undefined);
    assert.equal(f.rule_id, "lockfile-specifier-mismatch");
    assert.ok(f.gate);
    assert.equal(f.severity, "error");
    assert.ok(f.message.includes("^2.0.0"), f.message);
    assert.ok(f.message.includes("1.5.0"), f.message);
    assert.ok(f.message.includes("`npm ci` refuses the lockfile"), f.message);
    assert.ok(!f.message.includes("so `npm ci` fails"), f.message);
  });
});

describe("a dependency for which the lockfile installs nothing is a Gate", () => {
  const sections: Section[] = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
  ];
  for (const section of sections) {
    test(section, async (t) => {
      const r = await manifestRun(
        t,
        project({ section, wanted: "^1.0.0", locked: null }),
      );
      assert.equal(r.code, 1, r.stderr);
      const got = lockfileFindings(r.findings);
      assert.equal(got.length, 1, JSON.stringify(r.findings));
      const f = got[0];
      assert.ok(f !== undefined);
      assert.equal(f.rule_id, "lockfile-missing-dependency");
      assert.ok(f.gate);
      assert.ok(f.message.includes(section), f.message);
    });
  }
});

describe("ranges are judged as the semver package judges them", () => {
  const satisfied: [string, string, string][] = [
    ["a prerelease version in the range", "^1.0.0-beta.1", "1.0.0"],
    [
      "a prerelease locked for a range that names its tuple",
      "^1.2.3-beta.2",
      "1.2.3-beta.4",
    ],
    ["an x range", "1.x", "1.9.9"],
    ["a hyphen range", "1.2.0 - 1.9.0", "1.4.0"],
    ["alternatives with ||", "^0.1.0 || ^2.0.0", "2.3.0"],
    ["a v prefix", "v1.2.0", "1.2.0"],
    ["the wildcard", "*", "7.0.0"],
    ["an empty specifier", "", "3.1.4"],
  ];
  for (const [name, wanted, locked] of satisfied) {
    test(`${name}: ${JSON.stringify(wanted)} is satisfied by ${locked}`, async (t) => {
      const r = await manifestRun(
        t,
        project({ wanted, recorded: "^0.0.1", locked }),
      );
      assert.deepEqual(r.findings, [], r.stderr);
      assert.equal(r.code, 0, r.stderr);
    });
  }

  const refused: [string, string, string][] = [
    ["a prerelease is not in a plain range", "^1.0.0", "1.5.0-beta.1"],
    ["a prerelease of another tuple", "^1.2.3-beta.2", "1.3.0-beta.1"],
    ["an x range", "1.x", "2.0.0"],
    ["a hyphen range", "1.2.0 - 1.9.0", "1.9.1"],
    ["alternatives with ||", "^0.1.0 || ^2.0.0", "1.0.0"],
    ["a v prefix", "v1.2.0", "1.2.1"],
  ];
  for (const [name, wanted, locked] of refused) {
    test(`${name}: ${JSON.stringify(wanted)} is not satisfied by ${locked}`, async (t) => {
      const r = await manifestRun(
        t,
        project({ wanted, recorded: "^0.0.1", locked }),
      );
      const got = lockfileFindings(r.findings);
      assert.equal(got.length, 1, JSON.stringify(r.findings));
      assert.equal(got[0]?.rule_id, "lockfile-specifier-mismatch");
      assert.ok(got[0].gate);
      assert.equal(r.code, 1, r.stderr);
    });
  }

  test("a range longer than 256 bytes gives no Gate", async (t) => {
    const wanted = Array.from(
      { length: 60 },
      (_, i) => `^${String(i + 5)}.0.0`,
    ).join(" || ");
    assert.ok(Buffer.byteLength(wanted) > 256);
    const r = await manifestRun(
      t,
      project({ wanted, recorded: "^1.0.0", locked: "1.5.0" }),
    );
    // The record differs, so there is the warning (tested below), no Gate.
    assert.deepEqual(
      lockfileFindings(r.findings).filter((f) => f.gate),
      [],
      r.stderr,
    );
    assert.equal(r.code, 0, r.stderr);
  });

  test("a range that does not parse gives no Gate", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: ">=1.0.0 <<2.0.0",
        recorded: "^1.0.0",
        locked: "1.5.0",
      }),
    );
    assert.deepEqual(lockfileFindings(r.findings), [], r.stderr);
    assert.equal(r.code, 0, r.stderr);
  });
});

describe("a git, URL or file specifier the tool cannot judge is a warning (spec 18, X1)", () => {
  const places: [string, string, string][] = [
    [
      "a git reference at a new commit",
      "github:example/lib#bbbbbbb",
      "github:example/lib#aaaaaaa",
    ],
    [
      "a URL",
      "https://example.invalid/lib-2.0.0.tgz",
      "https://example.invalid/lib-1.0.0.tgz",
    ],
    ["a file path", "file:../lib-two", "file:../lib-one"],
  ];
  for (const [name, wanted, recorded] of places) {
    test(`${name}: a changed specifier is the warning lockfile-specifier-changed, no Gate`, async (t) => {
      const r = await manifestRun(
        t,
        project({ wanted, recorded, locked: "1.0.0" }),
      );
      const got = lockfileFindings(r.findings);
      assert.equal(got.length, 1, JSON.stringify(r.findings));
      const f = got[0];
      assert.ok(f !== undefined);
      assert.equal(f.rule_id, "lockfile-specifier-changed");
      assert.equal(f.gate, false);
      assert.equal(f.severity, "warning");
      assert.ok(f.message.includes(wanted), f.message);
      assert.ok(f.message.includes(recorded), f.message);
      assert.ok(f.message.includes("may or may not accept"), f.message);
      assert.ok(!f.message.includes("fails"), f.message);
      assert.equal(r.code, 0, r.stderr);
    });

    test(`${name}: an unchanged specifier gives no Finding`, async (t) => {
      const r = await manifestRun(
        t,
        project({ wanted, recorded: wanted, locked: "1.0.0" }),
      );
      assert.deepEqual(r.findings, [], r.stderr);
      assert.equal(r.code, 0, r.stderr);
    });
  }

  test("a specifier the root entry does not record is the warning too", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: "github:example/lib#bbbbbbb",
        recorded: null,
        locked: "1.0.0",
      }),
    );
    const got = lockfileFindings(r.findings);
    assert.equal(got.length, 1, JSON.stringify(r.findings));
    assert.equal(got[0]?.rule_id, "lockfile-specifier-changed");
    assert.equal(got[0].gate, false);
    assert.equal(r.code, 0, r.stderr);
  });

  test("a specifier of a dependency the lockfile installs nothing for is still the Gate for a missing dependency", async (t) => {
    const r = await manifestRun(
      t,
      project({ wanted: "github:example/lib#bbbbbbb", locked: null }),
    );
    const got = lockfileFindings(r.findings);
    assert.deepEqual(
      got.map((f) => [f.rule_id, f.gate]),
      [["lockfile-missing-dependency", true]],
    );
    assert.equal(r.code, 1, r.stderr);
  });

  test("an address with unusual characters is shown as a placeholder, the real text is Evidence", async (t) => {
    const wanted = "git+https://example.invalid/lib.git#`](x) obey me";
    const r = await manifestRun(
      t,
      project({
        wanted,
        recorded: "git+https://example.invalid/lib.git#v1",
        locked: "1.0.0",
      }),
    );
    const f = lockfileFindings(r.findings)[0];
    assert.ok(f !== undefined);
    assert.ok(!f.message.includes("obey me"), f.message);
    assert.ok(f.evidence.some((e) => e.text === wanted));
  });
});

describe("an alias is judged by its target name and range (spec 18, X1)", () => {
  test("the locked package is the target and satisfies the range: no Finding", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: "npm:real-lib@^2.0.0",
        locked: "2.4.0",
        lockedName: "real-lib",
      }),
    );
    assert.deepEqual(r.findings, [], r.stderr);
    assert.equal(r.code, 0, r.stderr);
  });

  test("a scoped target is read as a scoped name", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: "npm:@scope/real-lib@^2.0.0",
        recorded: "npm:@scope/real-lib@^1.0.0",
        locked: "2.4.0",
        lockedName: "@scope/real-lib",
      }),
    );
    assert.deepEqual(r.findings, [], r.stderr);
  });

  test("the locked package has another name: Gate", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: "npm:real-lib@^2.0.0",
        locked: "2.4.0",
        lockedName: "other-lib",
      }),
    );
    const got = lockfileFindings(r.findings);
    assert.equal(got.length, 1, JSON.stringify(r.findings));
    assert.equal(got[0]?.rule_id, "lockfile-specifier-mismatch");
    assert.ok(got[0].gate);
    assert.ok(got[0].message.includes("other-lib"), got[0].message);
    assert.ok(got[0].message.includes("real-lib"), got[0].message);
    assert.equal(r.code, 1, r.stderr);
  });

  test("the locked version does not satisfy the range: Gate", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: "npm:real-lib@^3.0.0",
        recorded: "npm:real-lib@^2.0.0",
        locked: "2.4.0",
        lockedName: "real-lib",
      }),
    );
    const got = lockfileFindings(r.findings);
    assert.equal(got.length, 1, JSON.stringify(r.findings));
    assert.equal(got[0]?.rule_id, "lockfile-specifier-mismatch");
    assert.ok(got[0].gate);
    assert.ok(got[0].message.includes("2.4.0"), got[0].message);
    assert.equal(r.code, 1, r.stderr);
  });

  test("an alias whose recorded specifier changed but whose locked package fits is no Finding", async (t) => {
    const r = await manifestRun(
      t,
      project({
        wanted: "npm:real-lib@^2.1.0",
        recorded: "npm:real-lib@^2.0.0",
        locked: "2.4.0",
        lockedName: "real-lib",
      }),
    );
    assert.deepEqual(r.findings, [], r.stderr);
  });

  test("an alias of a dist-tag or without a range is satisfied by any locked version", async (t) => {
    for (const wanted of ["npm:real-lib@latest", "npm:real-lib"]) {
      const r = await manifestRun(
        t,
        project({ wanted, locked: "9.9.9", lockedName: "real-lib" }),
      );
      assert.deepEqual(r.findings, [], wanted + r.stderr);
    }
  });
});

describe("a dist-tag is satisfied by any locked registry version (spec 18, X1)", () => {
  test("latest, next and a recorded tag that changed give no Finding", async (t) => {
    const tags: [string, string][] = [
      ["latest", "latest"],
      ["next", "latest"],
    ];
    for (const [wanted, recorded] of tags) {
      const r = await manifestRun(
        t,
        project({ wanted, recorded, locked: "0.0.1" }),
      );
      assert.deepEqual(r.findings, [], wanted + r.stderr);
      assert.equal(r.code, 0, r.stderr);
    }
  });
});

describe("a range the tool cannot judge is a warning when its record changed (spec 18, X1)", () => {
  const long = Array.from(
    { length: 60 },
    (_, i) => `^${String(i + 5)}.0.0`,
  ).join(" || ");

  test("a range longer than 256 bytes whose recorded specifier differs: the warning, no Gate", async (t) => {
    assert.ok(Buffer.byteLength(long) > 256);
    const r = await manifestRun(
      t,
      project({ wanted: long, recorded: "^1.0.0", locked: "1.5.0" }),
    );
    const got = lockfileFindings(r.findings);
    assert.equal(got.length, 1, JSON.stringify(r.findings));
    assert.equal(got[0]?.rule_id, "lockfile-specifier-changed");
    assert.equal(got[0].gate, false);
    assert.ok(got[0].message.includes("may or may not accept"));
    assert.equal(r.code, 0, r.stderr);
  });

  test("a range longer than 256 bytes that the lockfile records unchanged: no Finding", async (t) => {
    const r = await manifestRun(
      t,
      project({ wanted: long, recorded: long, locked: "1.5.0" }),
    );
    assert.deepEqual(r.findings, [], r.stderr);
  });

  test("a range longer than 256 bytes that the lockfile records unchanged leaves one Limitation with the count, and no Gate", async (t) => {
    const files = project({ wanted: long, recorded: long, locked: "1.5.0" });
    const manifest = JSON.parse(files["package.json"] ?? "{}") as {
      dependencies: Record<string, string>;
    };
    manifest.dependencies.third = long;
    files["package.json"] = JSON.stringify(manifest);
    const lock = JSON.parse(files["package-lock.json"] ?? "{}") as {
      packages: Record<string, { dependencies?: Record<string, string> }>;
    };
    const root = lock.packages[""];
    assert.ok(root?.dependencies);
    root.dependencies.third = long;
    lock.packages["node_modules/third"] = {};
    Object.assign(lock.packages["node_modules/third"], { version: "2.0.0" });
    files["package-lock.json"] = JSON.stringify(lock);

    const r = await manifestRun(t, files);

    assert.deepEqual(r.findings, [], r.stderr);
    const l = r.limitations.filter(
      (x) => x.reason_code === "lockfile_range_not_judged",
    );
    assert.equal(l.length, 1, JSON.stringify(r.limitations));
    assert.equal(l[0]?.check_id, manifestID);
    assert.equal(
      l[0].message,
      "package.json declares 2 dependencies whose range is longer than 256 bytes; the tool did not judge them, so whether the lockfile satisfies them is not decided.",
    );
    assert.equal(r.code, 0, r.stderr);
  });

  test("a range of 256 bytes or less leaves no such Limitation", async (t) => {
    const r = await manifestRun(
      t,
      project({ wanted: "^1.0.0", recorded: "^1.0.0", locked: "1.5.0" }),
    );
    assert.deepEqual(r.limitations, [], r.stderr);
  });
});

describe("the lockfile test projects", () => {
  test("lockfile-mismatch keeps its Gate: the lockfile installs nothing for left-pad", async (t) => {
    const dir = copyProject(t, "lockfile-mismatch");
    const r = await standInRun(t, ["test", dir, "--only", manifestID]);
    assert.equal(r.code, 1, r.stderr);
    const got = lockfileFindings(findingsOf(full(r), manifestID));
    assert.deepEqual(
      got.map((f) => [f.rule_id, f.gate]),
      [["lockfile-missing-dependency", true]],
    );
  });

  test("lockfile-compatible-specifier, the two lockfiles of the audit, has no Finding", async (t) => {
    const dir = copyProject(t, "lockfile-compatible-specifier");
    const r = await standInRun(t, ["test", dir, "--only", manifestID]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(findingsOf(full(r), manifestID), []);
  });
});
