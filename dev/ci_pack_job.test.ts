// What the `pack` job of .github/workflows/ci.yml promises, stated from the
// outside: every event packs the tarball, installs it globally from the file
// and runs the installed program, and keeps the exact bytes as a workflow
// artifact. The workflow is read as text; nothing here runs a CI system.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { unmarshal } from "../internal/yamlv3/yaml.ts";

const root = join(import.meta.dirname, "..");

type Plain =
  string | number | boolean | null | Plain[] | { [k: string]: Plain };

function plain(v: unknown): Plain {
  if (v instanceof Map) {
    const o: Record<string, Plain> = {};
    for (const [k, x] of v) {
      o[String(k)] = plain(x);
    }
    return o;
  }
  if (Array.isArray(v)) {
    return v.map(plain);
  }
  return typeof v === "bigint" ? Number(v) : (v as Plain);
}

function str(v: Plain | undefined): string {
  assert.equal(typeof v, "string");
  return v as string;
}

function object(v: Plain | undefined): Record<string, Plain> {
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v));
  return v;
}

function array(v: Plain | undefined): Plain[] {
  assert.ok(Array.isArray(v));
  return v;
}

const text = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const workflow = object(plain(unmarshal(Buffer.from(text), { kind: "any" })));
const pack = object(object(workflow.jobs).pack);
const steps = array(pack.steps).map(object);

/** stepWith returns the one step whose `run` or `uses` contains needle. */
function stepWith(needle: string): Record<string, Plain> {
  const found = steps.filter(
    (s) =>
      (typeof s.run === "string" && s.run.includes(needle)) ||
      (typeof s.uses === "string" && s.uses.includes(needle)),
  );
  assert.equal(found.length, 1, `exactly one step has ${needle}`);
  const [one] = found;
  assert.ok(one);
  return one;
}

function index(step: Record<string, Plain>): number {
  return steps.indexOf(step);
}

test("the pack job runs on every pull request and every push to main", () => {
  const on = object(workflow.on);
  assert.ok("pull_request" in on);
  assert.deepEqual(object(on.push).branches, ["main"]);
  assert.equal(pack.if, undefined, "no condition on the job");
});

test("the pack job can read the repository and nothing else", () => {
  assert.deepEqual(pack.permissions, { contents: "read" });
});

test("the job checks out the head commit of a pull request, not GitHub's merge commit", () => {
  const checkout = stepWith("actions/checkout@");
  const ref = str(object(checkout.with).ref);
  assert.match(ref, /github\.event\.pull_request\.head\.sha/);
  assert.match(ref, /github\.sha/);
});

test("the job packs with the repository's pack script, outside the work tree and never as dirty", () => {
  const run = str(stepWith("dev/pack/main.ts").run);
  assert.match(
    run,
    /node dev\/pack\/main\.ts -o "\$[A-Z_]+\/[^"]*js-prueffactory\.tgz"/,
  );
  assert.doesNotMatch(run, /allow-dirty/);
});

test("the job installs the tarball globally from the file, then checks the installed program", () => {
  const install = stepWith("npm install --global");
  assert.match(
    str(install.run),
    /npm install --global "\$[A-Z_]+\/[^"]*js-prueffactory\.tgz"/,
  );
  const check = stepWith("dev/ci-installed-check.sh");
  assert.ok(index(stepWith("dev/pack/main.ts")) < index(install));
  assert.ok(index(install) < index(check));
  const run = str(check.run);
  // Not from the work tree: its sources have no installed copy of the program.
  assert.match(run, /cd "\$RUNNER_TEMP"/);
});

test("the check names the commit under test, the version of package.json and a test project", () => {
  const check = stepWith("ci-installed-check.sh");
  assert.match(
    str(object(pack.env).EXPECTED_COMMIT),
    /github\.event\.pull_request\.head\.sha/,
  );
  assert.match(str(check.run), /"\$EXPECTED_COMMIT"/);
  assert.match(str(check.run), /testdata\/projects\/clean-mocha/);
  assert.match(str(check.run), /package\.json/);
});

test("the installed program is not the one in the work tree", () => {
  const install = stepWith("npm install --global");
  assert.match(str(install.run), /GITHUB_WORKSPACE/);
});

test("the job prints the SHA-256 of the tarball and writes SHA256SUMS next to it", () => {
  const sums = stepWith("sha256sum");
  const run = str(sums.run);
  assert.match(run, /sha256sum js-prueffactory\.tgz > SHA256SUMS/);
  assert.match(run, /cat SHA256SUMS/);
  assert.ok(index(sums) < index(stepWith("actions/upload-artifact@")));
});

test("the tarball and SHA256SUMS are uploaded as one artifact and a missing file fails the job", () => {
  const upload = stepWith("actions/upload-artifact@");
  const withs = object(upload.with);
  assert.equal(withs.name, "package-tarball");
  const paths = str(withs.path)
    .split("\n")
    .filter((p) => p !== "");
  assert.equal(paths.length, 2);
  assert.match(paths[0] ?? "", /js-prueffactory\.tgz$/);
  assert.match(paths[1] ?? "", /SHA256SUMS$/);
  assert.equal(withs["if-no-files-found"], "error");
});

test("every action of the job is pinned by a full commit SHA with a version comment", () => {
  for (const line of text.split("\n")) {
    const at = line.indexOf("uses: ");
    if (at < 0 || line.trimStart().startsWith("#")) continue;
    const [action = "", comment = ""] = line.slice(at + 6).split(" # ");
    assert.match(action, /^[\w./-]+@[0-9a-f]{40}$/, line);
    assert.match(comment, /^v\d/, line);
  }
});

test("no run step of the job puts an expression into its script", () => {
  for (const s of steps) {
    if (typeof s.run === "string") {
      assert.doesNotMatch(s.run, /\$\{\{/, s.run);
    }
  }
});

test("the comment at the top of ci.yml names the pack job", () => {
  const header = text.split("\nname: ci")[0] ?? "";
  assert.match(header, /pack/i);
  assert.match(header, /tarball/);
});
