import assert from "node:assert/strict";
import { test } from "node:test";

import { tree } from "./checks.testutil.ts";
import { dockerfileHeadBytes } from "./dockerfile_head.ts";
import { dockerfileLimitation } from "./repository_dockerfile.ts";
import {
  dockerfileName,
  dockerfileRefusals,
  dockerfileTargets,
  openAPITargets,
  shellTargets,
} from "./repo_targets.ts";

test("Dockerfile targets are the three naming forms outside Test data", (t) => {
  const proj = tree(t, {
    Dockerfile: "FROM scratch\n",
    "docker/Dockerfile.prod": "FROM scratch\n",
    "docker/app.Dockerfile": "FROM scratch\n",
    "docker/dockerfile": "FROM scratch\n", // wrong case
    "docker/Dockerfile-notes.txt": "not one\n",
    "docker/MyDockerfile": "not one\n",
    "test/fixtures/Dockerfile": "FROM scratch\n", // Test data
    "weird [1] {a,b}*/Dockerfile": "FROM scratch\n", // glob characters stay literal
    "node_modules/dep/Dockerfile": "FROM scratch\n",
  });
  assert.deepEqual(dockerfileTargets(proj), [
    "Dockerfile",
    "docker/Dockerfile.prod",
    "docker/app.Dockerfile",
    "weird [1] {a,b}*/Dockerfile",
  ]);
});

test("shell targets come from the extension or the shebang and get a dialect", (t) => {
  const proj = tree(t, {
    "a.sh": "echo hi\n",
    "b.bash": "echo hi\n",
    "bin/run": "#!/usr/bin/env bash\necho hi\n",
    "bin/start": "#!/bin/sh\necho hi\n",
    "bin/envs": "#!/usr/bin/env -S bash -e\necho hi\n",
    "bin/node-cli": "#!/usr/bin/env node\nconsole.log(1)\n",
    "bin/py": "#!/usr/bin/python\n",
    "c.txt": "#!/bin/bash\n", // the shebang alone makes it a script
    "shebang-wins.sh": "#!/bin/bash\necho hi\n",
    "dash.sh": "#!/bin/dash\necho hi\n",
    "notes.md": "# hello\n",
    "test/fixtures/x.sh": "echo hi\n", // Test data
    "node_modules/d/x.sh": "echo hi\n",
    empty: "",
    // Go's strings.Fields splits at U+0085 and at tabs too.
    "bin/nel": "#!/usr/bin/env\u0085bash\n",
    "bin/tab": "#!/usr/bin/env\tsh\n",
  });
  const got = Object.fromEntries(
    shellTargets(proj).map((s) => [s.path, s.dialect]),
  );
  assert.deepEqual(got, {
    "a.sh": "sh",
    "b.bash": "bash",
    "bin/run": "bash",
    "bin/start": "sh",
    "bin/envs": "bash",
    "c.txt": "bash",
    "shebang-wins.sh": "bash",
    "dash.sh": "dash",
    "bin/nel": "bash",
    "bin/tab": "sh",
  });
});

test("OpenAPI targets need a top-level openapi or swagger key", (t) => {
  const proj = tree(t, {
    "api/openapi.yaml": "openapi: 3.0.3\ninfo:\n  title: x\n",
    "api/old.yml": "swagger: '2.0'\n",
    "api/spec.json": '{"openapi": "3.1.0", "info": {}}',
    "api/swagger.json": '{"swagger": "2.0"}',
    "api/quoted.yaml": '"openapi": 3.0.0\n',
    "api/nested.yaml": "servers:\n  openapi: 3.0.0\n", // not top level
    "api/other.json": '{"info": {"openapi": "3.0.0"}}', // not top level
    "api/comment.yaml": "# openapi: 3.0.0\nfoo: bar\n", // comment
    "api/notes.txt": "openapi: 3.0.0\n", // not YAML or JSON
    "api/broken.json": '{"openapi": ', // does not parse
    "test/fixtures/api.yml": "openapi: 3.0.0\n", // Test data
    "weird [x]/api.yaml": "openapi: 3.0.0\n",
    "remote.yaml":
      "openapi: 3.0.0\npaths:\n  /a:\n    $ref: 'https://example.com/a.yaml'\n",
    "local.yaml": "openapi: 3.0.0\npaths:\n  /a:\n    $ref: './a.yaml'\n",
    "remote.json":
      '{"openapi":"3.0.0","paths":{"/a":{"$ref":"http://example.com/a.json"}}}',
    // A carriage return ends a line in YAML, and the key is read from the
    // parsed map (spec 19, ticket 17), not from a pattern. The \s of the $ref
    // pattern has no \v and no NEL, as Go's.
    "cr.yaml": "x: 1\ropenapi: 3.0.0\n",
    "vt.yaml":
      "openapi: 3.0.0\npaths:\n  $ref:\v'https://example.com/a.yaml'\n",
    "nel.yaml":
      "openapi: 3.0.0\npaths:\n  $ref:\u0085'https://example.com/a.yaml'\n",
    // Spec 19, ticket 17: the key must hold a version.
    "version-missing.yaml": "openapi: 3\n",
    "config.yaml": "swagger:\n  enabled: true\n",
  });
  const got = Object.fromEntries(
    openAPITargets(proj).map((a) => [a.path, a.remoteRef]),
  );
  assert.deepEqual(got, {
    "api/openapi.yaml": false,
    "api/old.yml": false,
    "api/spec.json": false,
    "api/swagger.json": false,
    "api/quoted.yaml": false,
    "weird [x]/api.yaml": false,
    "remote.yaml": true,
    "local.yaml": false,
    "remote.json": true,
    "cr.yaml": false,
    "vt.yaml": false,
    "nel.yaml": false,
  });
});

test("Dockerfile names: the stems with a separator and a suffix, and a .dockerfile ending", () => {
  const accepted = [
    "Dockerfile",
    "Containerfile",
    "Dockerfile.prod",
    "Dockerfile-dev",
    "Dockerfile_prod",
    "Containerfile.prod",
    "Dockerfile.prod.1",
    "app.dockerfile",
    "app.Dockerfile",
    "APP.DOCKERFILE",
    "Dockerfile-md-notes",
  ];
  const refused = [
    "Dockerfile.dockerignore",
    "Dockerfile.md",
    "Dockerfile.MD",
    "Dockerfile.txt",
    "Dockerfile.bak",
    "Dockerfile.orig",
    "Dockerfile.tmp",
    "Dockerfile.swp",
    "Dockerfile.j2",
    "Dockerfile.tmpl",
    "Dockerfile.tpl",
    "Dockerfile.erb",
    "Dockerfile.in",
    "Containerfile.bak",
    "Dockerfile.prod.bak",
    "Dockerfile_prod.in",
    "Dockerfile-md",
    "Dockerfile.",
    "Dockerfile-",
    "Dockerfilex",
    "MyDockerfile",
    "dockerfile",
    "containerfile",
    ".dockerfile",
    "Dockerfile.dockerfile.bak",
  ];
  for (const name of accepted) {
    assert.equal(dockerfileName(name), true, name);
  }
  for (const name of refused) {
    assert.equal(dockerfileName(name), false, name);
  }
});

test("a Dockerfile target needs FROM as its first instruction", (t) => {
  const proj = tree(t, {
    Dockerfile: "# syntax=docker/dockerfile:1\nARG V=1\nFROM node:${V}\n",
    "a/Containerfile": "FROM scratch\n",
    "b/Dockerfile": "RUN echo hi\n",
    "c/Dockerfile.md": "FROM scratch\n",
    "d/Dockerfile": "# FROM scratch\n",
    "e/app.dockerfile": "FROM scratch\n",
    "dist/Dockerfile": "FROM scratch\n",
  });
  assert.deepEqual(dockerfileTargets(proj), [
    "Dockerfile",
    "a/Containerfile",
    "e/app.dockerfile",
  ]);
});

test("a script named for a shell is a target unless its shebang names another interpreter", (t) => {
  const proj = tree(t, {
    "a.sh": "echo hi\n",
    "z.sh": "#!/bin/zsh\necho hi\n",
    "f.sh": "#!/usr/bin/env fish\necho hi\n",
    "n.sh": "#!/usr/bin/env node\n",
    "p.sh": "#!/usr/bin/python3\n",
    "p.bash": "#!/usr/bin/python3\n",
    "k.sh": "#!/bin/ksh\n",
    "e.sh": "#!/usr/bin/env\n",
    "bin/d": "#!/bin/dash\n",
    "bin/k": "#!/usr/bin/env ksh\n",
    "bin/z": "#!/bin/zsh\n",
    "dist/run.sh": "echo hi\n",
  });
  const got = Object.fromEntries(
    shellTargets(proj).map((s) => [s.path, s.dialect]),
  );
  assert.deepEqual(got, {
    "a.sh": "sh",
    "k.sh": "ksh",
    "e.sh": "sh",
    "bin/d": "dash",
    "bin/k": "ksh",
  });
});

test("a file with a Dockerfile name that holds a NUL byte, or no instruction in its first 64 KiB, is named as refused", (t) => {
  const proj = tree(t, {
    Dockerfile: "FROM scratch\n",
    "binary/Dockerfile": "FROM scratch\n\0\n",
    "late/Dockerfile":
      "# ".padEnd(dockerfileHeadBytes + 10, "c") + "\nFROM x\n",
    "note/Dockerfile": "RUN echo hi\n",
    "empty/Dockerfile": "",
  });
  assert.deepEqual(dockerfileTargets(proj), ["Dockerfile"]);
  assert.deepEqual(dockerfileRefusals(proj), [
    { path: "binary/Dockerfile", cause: "binary" },
    { path: "late/Dockerfile", cause: "head_too_long" },
  ]);
});

test("the Limitation of refused Dockerfile candidates names each with its cause", () => {
  assert.deepEqual(dockerfileLimitation("repository.dockerfile", []), []);
  assert.deepEqual(
    dockerfileLimitation("repository.dockerfile", [
      { path: "a/Dockerfile", cause: "binary" },
      { path: "b/Dockerfile", cause: "head_too_long" },
    ]),
    [
      {
        reason_code: "dockerfile_not_recognized",
        message:
          "2 file(s) with a Dockerfile name were not checked with hadolint, because the tool recognizes a Dockerfile by its first instruction within the first 64 KiB and a file with a NUL byte is binary: a/Dockerfile (binary), b/Dockerfile (head_too_long)",
        check_id: "repository.dockerfile",
        path: null,
      },
    ],
  );
});
