// What the `readiness` job of .github/workflows/ci.yml promises, stated from
// the outside: the way the README tells a user to run the tool in a CI job
// (the tarball installed next to a docker:dind service) is tested on every pull
// request and every push to `main`, with the bytes that the `pack` job built
// and no second pack. The workflow is read as text; nothing here runs a CI
// system, and the script's Docker path is tested by hand.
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
const jobs = object(workflow.jobs);
const readiness = object(jobs.readiness);
const steps = array(readiness.steps).map(object);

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

test("the readiness job runs on every pull request and every push to main, after pack", () => {
  const on = object(workflow.on);
  assert.ok("pull_request" in on);
  assert.deepEqual(object(on.push).branches, ["main"]);
  assert.equal(readiness.if, undefined, "no condition on the job");
  assert.deepEqual(readiness.needs, "pack");
});

test("the job runs on a Linux runner that has a Docker daemon", () => {
  assert.equal(readiness["runs-on"], "ubuntu-latest");
});

test("the job can read the repository and nothing else", () => {
  assert.deepEqual(readiness.permissions, { contents: "read" });
});

test("a failure of the script fails the job", () => {
  assert.equal(readiness["continue-on-error"], undefined);
  for (const s of steps) {
    assert.equal(s["continue-on-error"], undefined, JSON.stringify(s));
  }
  const run = str(stepWith("dev/ci-readiness.sh").run);
  assert.doesNotMatch(run, /\|\|/);
  assert.doesNotMatch(run, /set \+e/);
  assert.ok(
    typeof readiness["timeout-minutes"] === "number" &&
      readiness["timeout-minutes"] <= 30,
    "a time limit, so a hung dind cannot hold the job for six hours",
  );
});

test("the job takes the tarball from the artifact of pack and does not pack again", () => {
  const download = stepWith("actions/download-artifact@");
  const packUpload = array(object(jobs.pack).steps)
    .map(object)
    .find(
      (s) =>
        typeof s.uses === "string" &&
        s.uses.includes("actions/upload-artifact@"),
    );
  assert.ok(packUpload);
  assert.equal(
    object(download.with).name,
    object(packUpload.with).name,
    "the artifact that pack uploads",
  );
  assert.equal(object(download.with).name, "package-tarball");
  for (const s of steps) {
    if (typeof s.run === "string") {
      assert.doesNotMatch(s.run, /dev\/pack|npm pack|pack:tarball/, s.run);
    }
    assert.ok(
      typeof s.uses !== "string" || !s.uses.includes("upload-artifact"),
      "the job keeps no second tarball",
    );
  }
});

test("the tarball is checked against SHA256SUMS before the script gets it", () => {
  const sums = stepWith("sha256sum --check");
  assert.match(str(sums.run), /sha256sum --check SHA256SUMS/);
  assert.ok(index(stepWith("actions/download-artifact@")) < index(sums));
  assert.ok(index(sums) < index(stepWith("dev/ci-readiness.sh")));
});

test("the tarball names the commit under test", () => {
  assert.match(
    str(object(readiness.env).EXPECTED_COMMIT),
    /github\.event\.pull_request\.head\.sha/,
  );
  const checkout = stepWith("actions/checkout@");
  assert.match(
    str(object(checkout.with).ref),
    /github\.event\.pull_request\.head\.sha/,
  );
  const stamp = stepWith("vcsRevision");
  assert.match(str(stamp.run), /"\$EXPECTED_COMMIT"/);
  assert.ok(index(stamp) < index(stepWith("dev/ci-readiness.sh")));
});

test("the script runs with the downloaded file and with node_modules installed", () => {
  const run = str(stepWith("dev/ci-readiness.sh").run);
  assert.match(
    run,
    /dev\/ci-readiness\.sh --tarball "\$[A-Z_]+\/[^"]*js-prueffactory\.tgz"/,
  );
  assert.ok(
    index(stepWith("npm ci --ignore-scripts")) <
      index(stepWith("dev/ci-readiness.sh")),
  );
});

test("no run step of the job puts an expression into its script", () => {
  for (const s of steps) {
    if (typeof s.run === "string") {
      assert.doesNotMatch(s.run, /\$\{\{/, s.run);
    }
  }
});

test("the comment at the top of ci.yml names the readiness job and the dind service", () => {
  const header = text.split("\nname: ci")[0] ?? "";
  assert.match(header, /readiness/i);
  assert.match(header, /docker:dind/);
});
