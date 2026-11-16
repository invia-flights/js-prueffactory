// What the `publish` job of .github/workflows/ci.yml promises, stated from the
// outside: the tarball of main-latest is replaced only by a commit that passed
// every other job of the workflow, only on a push to main, with the bytes that
// the `pack` job built. The workflow is read as text; nothing here runs a CI
// system. What the script does is tested in ci_publish.test.ts.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
const publish = object(jobs.publish);
const steps = array(publish.steps).map(object);

/** publishers are the two jobs that write to the repository; neither waits for the other. */
const publishers = ["publish", "release"];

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

test("publish needs every other job of the workflow, so a job added later cannot be forgotten", () => {
  const others = Object.keys(jobs)
    .filter((name) => !publishers.includes(name))
    .sort();
  assert.ok(others.length >= 7, `the jobs are ${others.join(", ")}`);
  assert.deepEqual(
    [...array(publish.needs).map(str)].sort(),
    others,
    "the jobs that publish needs and the other jobs of ci.yml (not release, which runs for a tag only) are the same set",
  );
});

test("publish and release are the jobs that nothing waits for: no job needs one of them", () => {
  for (const [name, job] of Object.entries(jobs)) {
    const needs = object(job).needs;
    const list = needs === undefined ? [] : [needs].flat().map(str);
    for (const last of publishers) {
      assert.ok(!list.includes(last), `${name} needs ${last}`);
    }
  }
});

test("publish runs only for a push to main, and only when every job before it passed", () => {
  const condition = str(publish.if);
  assert.match(condition, /github\.event_name == 'push'/);
  assert.match(condition, /github\.ref == 'refs\/heads\/main'/);
  assert.doesNotMatch(
    condition,
    /always\(\)|failure\(\)|cancelled\(\)|success\(\)/,
    "a status function would let it run after a failed job (a bare condition keeps the implicit success())",
  );
  assert.equal(publish["continue-on-error"], undefined);
  const on = object(workflow.on);
  assert.ok("pull_request" in on, "pull requests run the other jobs");
  assert.deepEqual(object(on.push).branches, ["main"]);
  assert.doesNotMatch(condition, /tags/, "a tag never replaces main-latest");
});

test("every other job can read the repository and nothing else", () => {
  for (const [name, job] of Object.entries(jobs)) {
    if (publishers.includes(name)) continue;
    const permissions = object(job).permissions;
    assert.deepEqual(permissions, { contents: "read" }, name);
  }
});

test("only the publish job and the release job can write, and the workflow grants nothing by default", () => {
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(object(publish.permissions), { contents: "write" });
  assert.deepEqual(object(object(jobs.release).permissions), {
    contents: "write",
  });
  assert.equal(
    text.split("contents: write").length - 1,
    2,
    "contents: write appears twice in ci.yml: publish and release",
  );
});

test("publish has its own concurrency group and never cancels a running publish", () => {
  const own = object(publish.concurrency);
  assert.equal(own["cancel-in-progress"], false);
  const group = str(own.group);
  const workflowGroup = str(object(workflow.concurrency).group);
  assert.notEqual(group, workflowGroup);
  assert.doesNotMatch(
    group,
    /github\.ref|github\.sha|github\.run/,
    "one group for every push",
  );
});

test("the workflow's group cancels an older run of a pull request and never one on main", () => {
  const cancel = str(object(workflow.concurrency)["cancel-in-progress"]);
  assert.equal(cancel, "${{ github.event_name == 'pull_request' }}");
});

test("publish takes the tarball from the artifact of pack and does not pack again", () => {
  const download = stepWith("actions/download-artifact@");
  const packUpload = array(object(jobs.pack).steps)
    .map(object)
    .find(
      (s) =>
        typeof s.uses === "string" &&
        s.uses.includes("actions/upload-artifact@"),
    );
  assert.ok(packUpload);
  assert.equal(object(download.with).name, object(packUpload.with).name);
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

test("the script publishes the downloaded folder for the commit under test", () => {
  const download = stepWith("actions/download-artifact@");
  const run = stepWith("dev/ci-publish.sh");
  assert.ok(steps.indexOf(download) < steps.indexOf(run));
  assert.match(
    str(object(download.with).path),
    /^\$\{\{ runner\.temp \}\}\/package$/,
  );
  assert.equal(str(run.run), 'dev/ci-publish.sh "$RUNNER_TEMP/package"');
  const env = object(publish.env);
  assert.equal(env.EXPECTED_COMMIT, "${{ github.sha }}");
  assert.equal(env.GH_REPO, "${{ github.repository }}");
  assert.equal(env.GH_TOKEN, "${{ github.token }}");
  assert.ok(existsSync(join(root, "dev/ci-publish.sh")));
});

test("no run step of the job puts an expression into its script", () => {
  for (const s of steps) {
    if (typeof s.run === "string") {
      assert.doesNotMatch(s.run, /\$\{\{/, s.run);
    }
  }
});

test("every action of the job is pinned by commit and the job has a time limit", () => {
  for (const s of steps) {
    if (typeof s.uses === "string") {
      assert.match(s.uses, /@[0-9a-f]{40}$/, s.uses);
    }
    const checkout = typeof s.uses === "string" && s.uses.includes("checkout");
    if (checkout) {
      assert.equal(object(s.with)["persist-credentials"], false);
    }
  }
  assert.equal(typeof publish["timeout-minutes"], "number");
});

test("ci.yml is the only workflow: nothing else publishes main-latest", () => {
  assert.deepEqual(readdirSync(join(root, ".github/workflows")).sort(), [
    "ci.yml",
  ]);
});

test("the comment at the top of ci.yml names the publish job", () => {
  const header = text.split("\nname: ci")[0] ?? "";
  assert.match(header, /publish/i);
  assert.match(header, /main-latest/);
});
