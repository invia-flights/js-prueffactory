// Parts of report.md that only a Run with a failing test, Suppressions, hashed
// files and Services has. The tests assert the rows, not that a heading exists.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { finalize } from "../resultset/finalize.ts";
import { services as servicesSet } from "../resultset/resultsettest/states.testutil.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import type { Set } from "../resultset/types.ts";
import { newService } from "../resultset/zero.ts";
import { md, section } from "./render.testutil.ts";

/** lines returns the non-empty lines of a section. */
function lines(text: string): string[] {
  return text.split("\n").filter((l) => l !== "");
}

function gateOf(s: Set) {
  const f = s.findings.find((x) => x.gate);
  assert.ok(f, "the fixture has a Gate");
  return f;
}

describe('the "Re-run this test with" line', () => {
  test("a failing test names its runner and the command for it", () => {
    const out = md(servicesSet());
    const detail = section(out, "## Gates");
    assert.ok(
      lines(detail).includes(
        "Re-run this test with mocha: `npx mocha --fgrep 'cache expires an entry after its ttl' test/cache.test.js`",
      ),
      detail,
    );
  });

  test("the command is the one of the Suite's runner", () => {
    const s = servicesSet();
    const f = gateOf(s);
    assert.ok(f.reproduction.test);
    f.reproduction.test.runner = "node:test";
    f.reproduction.test.native_command = [
      "node",
      "--test",
      "--test-name-pattern=^cache expires an entry after its ttl$",
      "test/cache.test.js",
    ];
    finalize(s);
    assert.ok(
      lines(section(md(s), "## Gates")).includes(
        "Re-run this test with node:test: `node --test '--test-name-pattern=^cache expires an entry after its ttl$' test/cache.test.js`",
      ),
    );
  });

  test("a command that runs the test around a subtest says so, with the runner", () => {
    const s = servicesSet();
    const f = gateOf(s);
    assert.ok(f.reproduction.test);
    f.reproduction.test.runner = "node:test";
    f.reproduction.test.native_command_scope = "parent_test";
    f.reproduction.test.native_command = [
      "node",
      "--test",
      "--test-name-pattern=^cache$",
      "test/cache.test.js",
    ];
    finalize(s);
    const detail = lines(section(md(s), "## Gates"));
    assert.ok(
      detail.includes(
        "Re-run the test around this subtest with node:test (it runs all its subtests, because no name selects one subtest alone): `node --test '--test-name-pattern=^cache$' test/cache.test.js`",
      ),
      detail.join("\n"),
    );
    assert.ok(!detail.some((l) => l.startsWith("Re-run this test")));
  });

  test("a command that runs the whole file says so", () => {
    const s = servicesSet();
    const f = gateOf(s);
    assert.ok(f.reproduction.test);
    f.reproduction.test.native_command_scope = "file";
    f.reproduction.test.native_command = ["npx", "mocha", "test/cache.test.js"];
    finalize(s);
    const detail = lines(section(md(s), "## Gates"));
    assert.ok(
      detail.includes(
        "Re-run the whole test file of this test with mocha (a name does not select this test alone): `npx mocha test/cache.test.js`",
      ),
      detail.join("\n"),
    );
  });

  test("the line follows the Re-run line and comes before the verification line", () => {
    const detail = lines(section(md(servicesSet()), "## Gates"));
    const rerun = detail.findIndex((l) => l.startsWith("Re-run: "));
    const test = detail.findIndex((l) =>
      l.startsWith("Re-run this test with "),
    );
    const verify = detail.findIndex((l) =>
      l.startsWith("A fix is verified by a later Run"),
    );
    assert.ok(rerun >= 0 && rerun < test && test < verify, detail.join("\n"));
  });

  test("a Gate that is not a test has no such line", () => {
    const s = servicesSet();
    const f = gateOf(s);
    f.reproduction.test = null;
    finalize(s);
    assert.ok(!md(s).includes("Re-run this test with"));
  });

  test("a runner and a command with awkward text stay inert", () => {
    const s = servicesSet();
    const f = gateOf(s);
    assert.ok(f.reproduction.test);
    f.reproduction.test.runner = "my`runner*";
    f.reproduction.test.native_command = ["run", "a|b", "it's", "`x`"];
    finalize(s);
    assert.ok(
      lines(section(md(s), "## Gates")).includes(
        "Re-run this test with my\\`runner\\*: ``run 'a|b' 'it'\\''s' '`x`'``",
      ),
    );
  });
});

describe("the Inventory tables", () => {
  test("the Suppression table has a row per kind and File class", () => {
    const inv = lines(section(md(servicesSet()), "## Inventory"));
    const at = inv.indexOf("| Suppression | File class | Count |");
    assert.ok(at >= 0, inv.join("\n"));
    assert.deepEqual(inv.slice(at, at + 4), [
      "| Suppression | File class | Count |",
      "|---|---|---|",
      "| eslint-disable | source | 3 |",
      "| ts-ignore | test_code | 1 |",
    ]);
  });

  test("the file hash table has a row per file, with its role and digest", () => {
    const inv = lines(section(md(servicesSet()), "## Inventory"));
    const at = inv.indexOf("| File | Role | SHA-256 |");
    assert.ok(at >= 0, inv.join("\n"));
    assert.deepEqual(inv.slice(at, at + 5), [
      "| File | Role | SHA-256 |",
      "|---|---|---|",
      `| \`api/package.json\` | manifest | \`${"cd".repeat(32)}\` |`,
      `| \`package.json\` | manifest | \`${"ab".repeat(32)}\` |`,
      `| \`test/cache.test.js\` | test | \`${"ef".repeat(32)}\` |`,
    ]);
  });

  test("a pipe in a file name does not start a new cell", () => {
    const s = servicesSet();
    s.inventory.file_hashes = [
      { path: "src/a|b.js", role: "test", sha256: "ab".repeat(32) },
    ];
    finalize(s);
    assert.ok(
      lines(section(md(s), "## Inventory")).includes(
        `| \`src/a\\|b.js\` | test | \`${"ab".repeat(32)}\` |`,
      ),
    );
  });

  test("a result set without them has neither table", () => {
    const inv = section(md(minimal()), "## Inventory");
    assert.ok(!inv.includes("| Suppression |"));
    assert.ok(!inv.includes("| File | Role | SHA-256 |"));
  });
});

describe("the Service details", () => {
  const services = (s: Set): string[] => {
    const text = section(
      md(s),
      "## Artifacts, versions, Contexts and Services",
    );
    const at = text.indexOf("Services:\n");
    assert.ok(at >= 0, text);
    return lines(text.slice(at + "Services:\n".length));
  };

  test("each Service has its status, reason, image, declared image and Contexts", () => {
    assert.deepEqual(services(servicesSet()), [
      "- `mongo` (mongodb): blocked, the compose entry uses MONGO_URL, which neither the project's .env file nor a default answers; the host environment is never used; image `mongo:8.0@sha256:4a4ab5d4834207389e0d7270fac988e21ffedccecba77991a552f755df229907`; declared `mongo:8`; compose file `compose.override.yaml`; also defined in `compose.yaml`; Contexts `C-0003`",
      "- `db` (postgres): not_started, no test suite ran in this Run, so the Service was not needed; declared `postgres:17`; compose file `compose.yaml`; also defined in `docker-compose.yml`",
      "- `cache` (valkey): started; image `valkey/valkey:8.1-alpine@sha256:081c2f5cb575efc901aa80ff9cdbd1ec6a301682fd35e1ebb4b0990a4a4a8507`; declared `valkey/valkey:8`; compose file `compose.yaml`; Contexts `C-0002`",
    ]);
  });

  test("a Service the suites of two packages used lists both Contexts", () => {
    const s = servicesSet();
    const cache = s.services.find((x) => x.compose_service === "cache");
    assert.ok(cache);
    cache.context_ids = ["C-0002", "C-0003"];
    finalize(s);
    assert.ok(
      services(s).some((l) =>
        l.endsWith(
          "; declared `valkey/valkey:8`; compose file `compose.yaml`; Contexts `C-0002`, `C-0003`",
        ),
      ),
    );
  });

  test("a Service without an image, declaration or Context says only its status", () => {
    const s = servicesSet();
    s.services = [
      newService({
        family: "other",
        compose_service: "queue",
        status: "not_started",
      }),
    ];
    finalize(s);
    assert.deepEqual(services(s), ["- `queue` (other): not_started"]);
  });

  test("Service names and reasons with awkward text stay inert", () => {
    const s = servicesSet();
    s.services = [
      newService({
        family: "redis",
        compose_service: "a`b",
        status: "blocked",
        reason: "needs <script> and [x](http://evil.example) # not a heading",
        declared_image: "redis:8",
      }),
    ];
    finalize(s);
    const [line, ...rest] = services(s);
    assert.deepEqual(rest, []);
    assert.equal(
      line,
      "- ``a`b`` (redis): blocked, needs &lt;script&gt; and \\[x\\](http\\://evil.example) # not a heading; declared `redis:8`",
    );
  });
});
