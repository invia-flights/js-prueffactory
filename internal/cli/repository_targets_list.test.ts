// Seam A without Docker: which files repository.dockerfile and repository.shell
// examine, and that no Check that reads content looks into Build output (spec
// 19, ticket 23; findings P12 and P16). Every test is a project of a few files
// and `list-checks --format json`.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import type { CheckId } from "../checks/catalog.ts";
import { examinesFileClass } from "../checks/file_class_table.ts";
import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";

const pkg = '{"name": "x", "version": "1.0.0"}\n';
const from = "FROM scratch\n";

/** applies says whether the Check applies to a project of the files. */
async function applies(
  t: TestContext,
  id: string,
  files: Record<string, string>,
): Promise<boolean> {
  const dir = projectWith(t, { "package.json": pkg, ...files });
  const l = await listChecksJSON(t, dir, "--format", "json");
  return applicabilityAt(l, id, "project")[0] === "applicable";
}

describe("repository.dockerfile targets", () => {
  for (const name of [
    "Dockerfile.md",
    "Dockerfile.dockerignore",
    "Dockerfile.j2",
    "Dockerfile.bak",
    "Dockerfile.orig",
    "Dockerfile.tmpl",
    "Dockerfile-notes.txt",
    "Dockerfile_prod.in",
  ]) {
    test(`${name} is no Dockerfile`, async (t) => {
      assert.equal(
        await applies(t, "repository.dockerfile", { [name]: from }),
        false,
      );
    });
  }

  for (const name of [
    "Containerfile",
    "app.dockerfile",
    "Dockerfile-dev",
    "Dockerfile_prod",
    "Dockerfile.prod",
    "Containerfile.prod",
    "docker/Dockerfile",
  ]) {
    test(`${name} is a Dockerfile`, async (t) => {
      assert.equal(
        await applies(t, "repository.dockerfile", { [name]: from }),
        true,
      );
    });
  }

  test("a name that only contains Dockerfile is no candidate", async (t) => {
    assert.equal(
      await applies(t, "repository.dockerfile", {
        MyDockerfile: from,
        "Dockerfile.": from,
        dockerfile: from,
      }),
      false,
    );
  });

  describe("the first instruction decides", () => {
    const targets: [string, string, boolean][] = [
      ["FROM first", from, true],
      ["a lower-case from", "from scratch\n", true],
      [
        "comments, a parser directive and ARG lines before FROM",
        "# syntax=docker/dockerfile:1\n# escape=`\n\n# a comment\nARG V=1\nARG W\nFROM scratch\n",
        true,
      ],
      [
        "an ARG that continues on the next line",
        "ARG A=1 \\\n  B=2\nFROM scratch\n",
        true,
      ],
      ["CRLF line ends", "ARG V=1\r\nFROM scratch\r\n", true],
      ["a byte order mark", "﻿FROM scratch\n", true],
      ["RUN first", "RUN echo hi\nFROM scratch\n", false],
      ["no instruction", "", false],
      ["comments only", "# FROM scratch\n# nothing else\n", false],
      ["ARG only", "ARG V=1\n", false],
      ["a word that starts with FROM", "FROMAGE scratch\n", false],
      ["prose", "This is the build of the service.\n", false],
      ["a binary file", "\u0000\u0001\u0002FROM scratch\n", false],
    ];
    for (const [what, text, want] of targets) {
      test(`${what}: ${want ? "a target" : "no target"}`, async (t) => {
        assert.equal(
          await applies(t, "repository.dockerfile", { Dockerfile: text }),
          want,
        );
      });
    }

    test("a file of 100 MiB of comments is read in part and is no target", async (t) => {
      const big = "# comment\n".repeat((100 << 20) / 10);
      assert.equal(
        await applies(t, "repository.dockerfile", { Dockerfile: big }),
        false,
      );
    });

    test("a FROM before 100 MiB of other text stays a target", async (t) => {
      const big = from + "# comment\n".repeat((100 << 20) / 10);
      assert.equal(
        await applies(t, "repository.dockerfile", { Dockerfile: big }),
        true,
      );
    });
  });
});

describe("repository.shell targets", () => {
  for (const shebang of [
    "#!/bin/zsh",
    "#!/usr/bin/env zsh",
    "#!/usr/bin/fish",
    "#!/usr/bin/env node",
    "#!/usr/bin/python3",
    "#!/usr/bin/env -S python3 -u",
  ]) {
    test(`a .sh file with the shebang ${shebang} is no target`, async (t) => {
      assert.equal(
        await applies(t, "repository.shell", {
          "z.sh": `${shebang}\nprint 1\n`,
        }),
        false,
      );
    });
  }

  for (const [what, text] of [
    ["no shebang", "echo hi\n"],
    ["an empty file", ""],
    ["a shebang without an interpreter", "#!\necho hi\n"],
    ["a sh shebang", "#!/bin/sh\necho hi\n"],
    ["a bash shebang through env", "#!/usr/bin/env bash\necho hi\n"],
    ["a dash shebang", "#!/bin/dash\necho hi\n"],
  ] as const) {
    test(`a .sh file with ${what} is a target`, async (t) => {
      assert.equal(
        await applies(t, "repository.shell", { "run.sh": text }),
        true,
      );
    });
  }

  for (const [what, text] of [
    ["a dash shebang", "#!/bin/dash\necho hi\n"],
    ["a ksh shebang", "#!/bin/ksh\necho hi\n"],
    ["a dash shebang through env", "#!/usr/bin/env dash\necho hi\n"],
    ["a ksh shebang through env", "#!/usr/bin/env ksh\necho hi\n"],
  ] as const) {
    test(`a file without extension with ${what} is a target`, async (t) => {
      assert.equal(
        await applies(t, "repository.shell", { "bin/start": text }),
        true,
      );
    });
  }

  for (const [what, text] of [
    ["no shebang", "echo hi\n"],
    ["a zsh shebang", "#!/bin/zsh\necho hi\n"],
    ["a node shebang", "#!/usr/bin/env node\nconsole.log(1)\n"],
  ] as const) {
    test(`a file without extension with ${what} is no target`, async (t) => {
      assert.equal(
        await applies(t, "repository.shell", { "bin/start": text }),
        false,
      );
    });
  }
});

describe("Build output", () => {
  const buildOnly = {
    "dist/Dockerfile": from,
    "dist/run.sh": "#!/bin/sh\necho hi\n",
    "dist/openapi.json": '{"openapi": "3.0.3", "info": {}, "paths": {}}\n',
    "dist/order.schema.json":
      '{"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object"}\n',
    "build/Chart.yaml": "apiVersion: v2\nname: web\nversion: 0.1.0\n",
    "build/deploy.yaml":
      "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
  };

  for (const id of [
    "repository.dockerfile",
    "repository.shell",
    "api.lint",
    "schema.compile",
    "repository.helm",
    "repository.kubernetes",
  ]) {
    test(`${id} does not apply to a project whose only targets are Build output`, async (t) => {
      assert.equal(await applies(t, id, buildOnly), false);
    });
  }

  test("no Check of the table that leaves Build output out applies to a project of Build output only", async (t) => {
    const dir = projectWith(t, {
      "dist/index.js": "console.log(1);\n",
      "dist/app.min.js": "console.log(1);\n",
      "dist/data.json": '{"a": 1}\n',
      "dist/config.yaml": "a: 1\n",
      ...buildOnly,
      "build/compose.yaml": "services: {}\n",
    });
    const l = await listChecksJSON(t, dir, "--format", "json");
    const applying: string[] = [];
    for (const c of l.checks) {
      const project = c.applicability.find((a) => a.kind === "project");
      if (
        c.status === "implemented" &&
        project?.applicability === "applicable" &&
        !examinesFileClass(c.id as CheckId, "build_output")
      ) {
        applying.push(c.id);
      }
    }
    // quality.suppressions applies to every project and counts the comments
    // of Source code and Test code only, so a project of Build output has
    // none to count.
    assert.deepEqual(applying, ["quality.suppressions"]);
  });

  test("the same files outside Build output apply", async (t) => {
    const files: Record<string, string> = {};
    for (const [name, text] of Object.entries(buildOnly)) {
      files[name.replace(/^(dist|build)\//, "")] = text;
    }
    for (const id of [
      "repository.dockerfile",
      "repository.shell",
      "api.lint",
      "schema.compile",
      "repository.helm",
      "repository.kubernetes",
    ]) {
      assert.equal(await applies(t, id, files), true, id);
    }
  });
});
