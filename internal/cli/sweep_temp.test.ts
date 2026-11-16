import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import {
  LabelDeadline,
  LabelHost,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
} from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import { tempDir } from "./cli.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

// Seam A with the stand-in docker: what the sweep at the start of a Run does
// with the temporary folders that dead Runs left, and what the Run itself
// leaves in the temporary folder. A folder of the tool is named
// jspf-<run-id>-<six characters> and holds an owner file, jspf-owner.json,
// with the fields of the Docker labels.

const hour = 3_600_000;
const ownerFile = "jspf-owner.json";
const secret = "API_KEY=sk_prod_0000000000000000000000000000\n";

const args = (t: TestContext): string[] => [
  "test",
  copyProject(t, "typed-js-handlers"),
  "--only",
  "syntax.parse",
];

// Owner is what the owner file of one planted folder says about its Run.
interface Owner {
  host: string;
  pid: number;
  start: string | undefined;
  namespace: string | undefined;
  deadline: Date;
}

// me is this test process as a live Run on this machine states itself.
function me(deadline: Date): Owner {
  const start = ownProcessStart();
  assert.notEqual(start, undefined);
  return {
    host: hostname(),
    pid: process.pid,
    start,
    namespace: processNamespace(),
    deadline,
  };
}

// deadPid is the number of a process that has ended.
function deadPid(): number {
  const r = spawnSync("true");
  assert.ok(r.pid > 0);
  return r.pid;
}

// gone is the owner of a Run whose process has ended.
function gone(deadline: Date): Owner {
  return { ...me(deadline), pid: deadPid() };
}

function ownerText(runID: string, o: Owner): string {
  const fields: Record<string, string> = {
    [LabelRunID]: runID,
    [LabelHost]: o.host,
    [LabelPID]: String(o.pid),
    [LabelDeadline]: formatRFC3339(o.deadline),
  };
  if (o.start !== undefined) {
    fields[LabelPIDStart] = o.start;
  }
  if (o.namespace !== undefined) {
    fields[LabelPIDNamespace] = o.namespace;
  }
  return JSON.stringify(fields) + "\n";
}

// plant makes the folder name inside tmp with a Snapshot copy that holds a
// .env file, and returns its path. owner is the text of the owner file;
// undefined plants no owner file.
function plant(tmp: string, name: string, owner: string | undefined): string {
  const dir = join(tmp, name);
  mkdirSync(join(dir, "snapshot"), { recursive: true });
  writeFileSync(join(dir, "snapshot", ".env"), secret);
  if (owner !== undefined) {
    writeFileSync(join(dir, ownerFile), owner);
  }
  return dir;
}

interface Case {
  /** name is the case; it is also the six characters at the end of the folder name. */
  name: string;
  /** make plants the case in tmp and returns the path that is left to look at. */
  make: (tmp: string, runID: string, folder: string) => string;
  /** removed says whether the sweep takes it. */
  removed: boolean;
}

function cases(): Case[] {
  const past = new Date(Date.now() - hour);
  const future = new Date(Date.now() + hour);
  const planted =
    (o: Owner) =>
    (tmp: string, runID: string, folder: string): string =>
      plant(tmp, folder, ownerText(runID, o));
  const raw =
    (text: (runID: string) => string | undefined) =>
    (tmp: string, runID: string, folder: string): string =>
      plant(tmp, folder, text(runID));
  const fieldsWithout =
    (omit: string, pid = String(deadPid())) =>
    (runID: string): string =>
      JSON.stringify({
        [LabelRunID]: runID,
        [LabelHost]: hostname(),
        [LabelPID]: pid,
        [LabelDeadline]: formatRFC3339(past),
        [omit]: undefined,
      });
  return [
    { name: "gonefu", make: planted(gone(future)), removed: true },
    { name: "gonepa", make: planted(gone(past)), removed: true },
    { name: "livepa", make: planted(me(past)), removed: false },
    { name: "livefu", make: planted(me(future)), removed: false },
    {
      name: "reused",
      make: planted({ ...me(future), start: "1" }),
      removed: true,
    },
    // Another host or namespace: only the deadline decides.
    {
      name: "awaypa",
      make: planted({ ...me(past), host: "another-host" }),
      removed: true,
    },
    {
      name: "awayfu",
      make: planted({ ...gone(future), host: "another-host" }),
      removed: false,
    },
    {
      name: "nspast",
      make: planted({ ...me(past), namespace: "pid:[4026539999]" }),
      removed: true,
    },
    {
      name: "nsfutu",
      make: planted({ ...gone(future), namespace: "pid:[4026539999]" }),
      removed: false,
    },
    // Never touched: no owner file, a bad one, a link, a plain file.
    { name: "noowne", make: raw(() => undefined), removed: false },
    { name: "empty0", make: raw(() => ""), removed: false },
    { name: "badjso", make: raw(() => "{not json"), removed: false },
    { name: "array0", make: raw(() => "[]\n"), removed: false },
    {
      name: "nohost",
      make: raw(fieldsWithout(LabelHost)),
      removed: false,
    },
    {
      name: "nodead",
      make: raw(fieldsWithout(LabelDeadline)),
      removed: false,
    },
    {
      name: "pidtxt",
      make: raw(fieldsWithout(LabelPIDStart, "abc")),
      removed: false,
    },
    // The owner file names another Run than the folder does.
    {
      name: "wrongi",
      make: raw(() => ownerText("20250101T000000Z-someone-else", gone(past))),
      removed: false,
    },
    {
      name: "ownerd",
      make: (tmp, _runID, folder) => {
        const dir = plant(tmp, folder, undefined);
        mkdirSync(join(dir, ownerFile));
        return dir;
      },
      removed: false,
    },
    {
      name: "ownerl",
      make: (tmp, runID, folder) => {
        const dir = plant(tmp, folder, undefined);
        const real = join(tmp, "elsewhere-owner.json");
        writeFileSync(real, ownerText(runID, gone(past)));
        symlinkSync(real, join(dir, ownerFile));
        return dir;
      },
      removed: false,
    },
    {
      name: "linkto",
      make: (tmp, runID, folder) => {
        const target = plant(
          tmp,
          "target-" + folder,
          ownerText(runID, gone(past)),
        );
        symlinkSync(target, join(tmp, folder));
        return target;
      },
      removed: false,
    },
    {
      name: "plainf",
      make: (tmp, runID, folder) => {
        writeFileSync(join(tmp, folder), ownerText(runID, gone(past)));
        return join(tmp, folder);
      },
      removed: false,
    },
  ];
}

describe("the sweep of temporary folders at the start of a Run", () => {
  test("removes the folder of a dead Run or of one past its deadline whose process is not known to run, and nothing else", async (t) => {
    const tmp = tempDir(t);
    const all = cases().map((c) => {
      const runID = `20250101T000000Z-${c.name}`;
      const folder = `jspf-${runID}-${c.name}`;
      return { ...c, left: c.make(tmp, runID, folder) };
    });
    // Folders that do not have the tool's naming, with a dead owner.
    const strangers = [
      ["jspf-short", "20250101T000000Z-x"],
      ["other-20250101T000000Z-x-abcdef", "20250101T000000Z-x"],
      ["jspf-20250101T000000Z-x-abc", "20250101T000000Z-x"],
    ].map(([name, runID]) =>
      plant(tmp, name ?? "", ownerText(runID ?? "", gone(new Date(0)))),
    );

    const r = await standInRun(t, args(t), {}, { env: { TMPDIR: tmp } });

    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      all.filter((c) => existsSync(c.left) === c.removed).map((c) => c.name),
      [],
      "cases judged wrongly",
    );
    for (const s of strangers) {
      assert.ok(existsSync(s), `${s} was removed`);
    }
    // What stays is untouched, the .env of a kept Snapshot copy included.
    for (const c of all.filter((c) => !c.removed && c.name !== "plainf")) {
      assert.ok(existsSync(join(c.left, "snapshot", ".env")), c.name);
    }
    const count = String(all.filter((c) => c.removed).length);
    assert.match(
      r.stderr,
      new RegExp(
        `removed ${count} leftover temporary folder\\(s\\) of dead Runs`,
      ),
    );
    assert.equal(
      readdirSync(tmp).some((n) => n.startsWith("jspf-" + r.runID)),
      false,
      "the Run left its own folder",
    );
  });
});

describe("the time limit of the sweep of temporary folders", () => {
  test("ends the sweep with one warning, and the Run goes on", async (t) => {
    const tmp = tempDir(t);
    const planted: string[] = [];
    for (let i = 0; i < 400; i++) {
      const suffix = String(i).padStart(6, "0");
      const runID = `20250101T000000Z-many${suffix}`;
      planted.push(
        plant(
          tmp,
          `jspf-${runID}-${suffix}`,
          ownerText(runID, gone(new Date(Date.now() - hour))),
        ),
      );
    }

    const r = await standInRun(
      t,
      args(t),
      {},
      { env: { TMPDIR: tmp }, limits: { sweepMs: 1 } },
    );

    assert.equal(r.code, 0, r.stderr);
    const warnings = r.stderr
      .split("\n")
      .filter((l) => l.includes("the sweep of temporary folders of dead Runs"));
    assert.equal(warnings.length, 1, r.stderr);
    assert.match(
      warnings[0] ?? "",
      /warning: the sweep of temporary folders of dead Runs did not finish within 1ms; going on$/,
    );
    // The sweep stopped: not every folder is gone. What it removed is counted.
    assert.ok(
      planted.some((dir) => existsSync(dir)),
      "the sweep did not stop at its limit",
    );
  });
});

describe("the owner file of a Run", () => {
  test("is in the temporary folder before the first project file is copied, with the fields of the Docker labels", async (t) => {
    // A big sparse file keeps the copy busy long enough to look at it.
    const original = join(tempDir(t), "app");
    mkdirSync(original, { recursive: true });
    writeFileSync(
      join(original, "package.json"),
      '{"name":"app","version":"1.0.0"}\n',
    );
    writeFileSync(join(original, "big.bin"), "");
    truncateSync(join(original, "big.bin"), 128 * 1024 * 1024);
    const tmp = tempDir(t);
    let seen: string | undefined;
    let copyWithoutOwner = false;
    const poll = setInterval(() => {
      for (const name of readdirSync(tmp)) {
        if (!existsSync(join(tmp, name, "snapshot"))) {
          continue;
        }
        const file = join(tmp, name, ownerFile);
        if (!existsSync(file)) {
          copyWithoutOwner = true;
        } else {
          seen ??= readFileSync(file, "utf8");
        }
      }
    }, 1);
    t.after(() => {
      clearInterval(poll);
    });

    const r = await standInRun(
      t,
      ["test", original, "--only", "package.manifest"],
      {},
      { env: { TMPDIR: tmp } },
    );

    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      copyWithoutOwner,
      false,
      "the copy began without an owner file",
    );
    assert.notEqual(seen, undefined, "the test never saw the owner file");
    const fields = JSON.parse(seen ?? "{}") as Record<string, string>;
    assert.equal(fields[LabelRunID], r.runID);
    assert.equal(fields[LabelHost], hostname());
    assert.equal(fields[LabelPID], String(process.pid));
    assert.equal(fields[LabelPIDStart], ownProcessStart());
    assert.equal(fields[LabelPIDNamespace], processNamespace());
    assert.ok(
      Date.parse(fields[LabelDeadline] ?? "") > Date.now(),
      "the deadline is in the past",
    );
    assert.deepEqual(readdirSync(tmp), [], "the Run left its folder");
  });
});

describe("a temporary folder that cannot be removed at the end of the Run", () => {
  test("is named in one warning, and the Run still ends with its Report", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root can remove it");
      return;
    }
    const tmp = tempDir(t);
    // A folder cannot be removed when its parent cannot be written to. The
    // test closes the parent as soon as the copy is done.
    t.after(() => {
      try {
        chmodSync(tmp, 0o755);
      } catch {
        // the folder is gone already
      }
    });

    const r = await standInRun(
      t,
      args(t),
      {},
      {
        env: { TMPDIR: tmp },
        onStderrLine: (line) => {
          if (line.includes("snapshot taken")) {
            chmodSync(tmp, 0o555);
          }
        },
      },
    );
    chmodSync(tmp, 0o755);

    assert.equal(r.code, 0, r.stderr);
    const left = readdirSync(tmp);
    assert.equal(left.length, 1, "expected the Run's own folder to stay");
    const warnings = r.stderr
      .split("\n")
      .filter((l) => l.includes("warning") && l.includes("temporary folder"));
    assert.equal(warnings.length, 1, r.stderr);
    assert.ok(
      warnings[0]?.includes(join(tmp, left[0] ?? "")),
      `no path in: ${warnings[0] ?? ""}`,
    );
  });
});
