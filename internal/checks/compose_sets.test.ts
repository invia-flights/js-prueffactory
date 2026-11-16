import assert from "node:assert/strict";
import { test } from "node:test";

import { tree } from "./checks.testutil.ts";
import { composeSets } from "./compose_sets.ts";

test("the default set is the base file with its override; every other compose file is a set with the base file below it", (t) => {
  const proj = tree(t, {
    "compose.yaml": "services: {}\n",
    "compose.override.yaml": "services: {}\n",
    "compose.prod.yaml": "services: {}\n",
    // A second base file name loses to compose.yaml, and is validated with it.
    "docker-compose.yml": "services: {}\n",
    "docker-compose.override.yml": "services: {}\n",
    "docker-compose.ci.yml": "services: {}\n",
    // Not in the project root, so not discovered.
    "deploy/compose.yaml": "services: {}\n",
    "compose.txt": "not a compose file\n",
    "my-compose.yaml": "not discovered either\n",
    "composer.yaml": "not a compose file\n",
    "compose-notes.yml": "not a compose file\n",
  });
  assert.deepEqual(
    composeSets(proj).map((s) => s.files),
    [
      ["compose.yaml", "compose.override.yaml"],
      ["compose.yaml", "compose.prod.yaml"],
      ["compose.yaml", "docker-compose.ci.yml"],
      ["compose.yaml", "docker-compose.override.yml"],
      ["compose.yaml", "docker-compose.yml"],
    ],
  );
});

test("an override matches its base file in either YAML spelling", (t) => {
  const proj = tree(t, {
    "compose.yml": "services: {}\n",
    "compose.override.yaml": "services: {}\n",
  });
  assert.deepEqual(
    composeSets(proj).map((s) => s.files),
    [["compose.yml", "compose.override.yaml"]],
  );
});

test("without a base file every compose file is validated alone", (t) => {
  const proj = tree(t, {
    "compose.override.yaml": "services: {}\n",
    "docker-compose.dev.yml": "services: {}\n",
  });
  assert.deepEqual(
    composeSets(proj).map((s) => s.files),
    [["compose.override.yaml"], ["docker-compose.dev.yml"]],
  );
});

test("a project without compose files has no sets", (t) => {
  const proj = tree(t, {
    "package.json": "{}\n",
    "deploy/compose.yaml": "services: {}\n",
    "composer.yaml": "services: {}\n",
  });
  assert.deepEqual(composeSets(proj), []);
});
