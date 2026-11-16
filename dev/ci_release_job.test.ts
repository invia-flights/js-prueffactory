// What the `release` job of .github/workflows/ci.yml promises, stated from the
// outside: a pushed tag `v*` runs every job of the workflow and then `release`,
// which needs all of them, has the only other `contents: write` of the
// workflow and runs dev/ci-release.sh on the artifact of `pack`. `publish` does
// not run for a tag and `release` does not run for a branch. The workflow is
// read as text; nothing here runs a CI system. What the script does is tested in
// ci_release.test.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
const release = object(jobs.release);
const publish = object(jobs.publish);
const steps = array(release.steps).map(object);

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

test("a pushed tag v* starts the workflow, next to pull requests and pushes to main", () => {
  const on = object(workflow.on);
  assert.ok("pull_request" in on);
  assert.deepEqual(object(on.push).branches, ["main"]);
  assert.deepEqual(object(on.push).tags, ["v*"]);
});

test("release needs every job of the workflow that runs for a tag: all but publish and itself", () => {
  const others = Object.keys(jobs)
    .filter((name) => name !== "publish" && name !== "release")
    .sort();
  assert.ok(others.length >= 7, `the jobs are ${others.join(", ")}`);
  assert.deepEqual(
    [...array(release.needs).map(str)].sort(),
    others,
    "a job added later must be added to the needs of release",
  );
  assert.deepEqual(
    [...array(release.needs).map(str)].sort(),
    [...array(publish.needs).map(str)].sort(),
    "release waits for the same jobs as publish",
  );
});

test("release runs only for a pushed tag v*, publish never does, and release never runs for a branch", () => {
  const condition = str(release.if);
  assert.match(condition, /github\.event_name == 'push'/);
  assert.match(condition, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.doesNotMatch(
    condition,
    /always\(\)|failure\(\)|cancelled\(\)|success\(\)|refs\/heads/,
    "a status function would let it run after a failed job",
  );
  assert.equal(release["continue-on-error"], undefined);
  assert.match(str(publish.if), /github\.ref == 'refs\/heads\/main'/);
  assert.doesNotMatch(str(publish.if), /tags/);
});

test("release has the permissions it needs and no more", () => {
  assert.deepEqual(object(release.permissions), { contents: "write" });
  assert.deepEqual(workflow.permissions, {});
});

test("release has its own concurrency group per tag and never cancels a running release", () => {
  const own = object(release.concurrency);
  assert.equal(own["cancel-in-progress"], false);
  const group = str(own.group);
  assert.notEqual(group, str(object(workflow.concurrency).group));
  assert.notEqual(group, str(object(publish.concurrency).group));
  assert.match(group, /github\.ref_name/, "one group per tag");
});

test("release takes the tarball from the artifact of pack and does not pack again", () => {
  const download = stepWith("actions/download-artifact@");
  assert.equal(object(download.with).name, "package-tarball");
  for (const s of steps) {
    if (typeof s.run === "string") {
      assert.doesNotMatch(
        s.run,
        /dev\/pack|npm pack|pack:tarball|npm ci/,
        s.run,
      );
    }
    assert.ok(
      typeof s.uses !== "string" || !s.uses.includes("upload-artifact"),
      "no second tarball",
    );
  }
});

test("the script releases the downloaded folder for the pushed tag and the commit under test", () => {
  const download = stepWith("actions/download-artifact@");
  const run = stepWith("dev/ci-release.sh");
  assert.ok(steps.indexOf(download) < steps.indexOf(run));
  assert.equal(str(run.run), 'dev/ci-release.sh "$RUNNER_TEMP/package"');
  assert.match(
    str(object(download.with).path),
    /^\$\{\{ runner\.temp \}\}\/package$/,
  );
  const env = object(release.env);
  assert.equal(env.EXPECTED_COMMIT, "${{ github.sha }}");
  assert.equal(env.TAG, "${{ github.ref_name }}");
  assert.equal(env.GH_REPO, "${{ github.repository }}");
  assert.equal(env.GH_TOKEN, "${{ github.token }}");
  assert.ok(existsSync(join(root, "dev/ci-release.sh")));
});

test("no run step of the job puts an expression into its script", () => {
  for (const s of steps) {
    if (typeof s.run === "string") {
      assert.doesNotMatch(s.run, /\$\{\{/, s.run);
    }
  }
});

test("every action of the job is pinned by commit, the checkout keeps no credentials and the job has a time limit", () => {
  for (const s of steps) {
    if (typeof s.uses === "string") {
      assert.match(s.uses, /@[0-9a-f]{40}$/, s.uses);
    }
    if (typeof s.uses === "string" && s.uses.includes("checkout")) {
      assert.equal(object(s.with)["persist-credentials"], false);
      assert.equal(object(s.with).ref, "${{ github.sha }}");
    }
  }
  assert.equal(typeof release["timeout-minutes"], "number");
});

test("the comment at the top of ci.yml names the release job and the tag", () => {
  const header = text.split("\nname: ci")[0] ?? "";
  assert.match(header, /release/i);
  assert.match(header, /tag/i);
});
