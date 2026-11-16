// Seam A tests without Docker. The Budget is settled before Docker is looked
// up and announced on stderr, so a fake environment without `docker` on the
// PATH shows which Budget a Run would have had.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { existsSync } from "node:fs";
import { join } from "node:path";

import { defaultLimits } from "../limits/limits.ts";
import { defaultBudget, fastBudget } from "./budget.ts";
import { call, project, runMain, tempDir } from "./cli.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// budgetLine returns the progress line that announces the Budget.
function budgetLine(stderr: string): string {
  const line = stderr.split("\n").find((l) => l.includes("budget "));
  assert.ok(line !== undefined, `no budget line in stderr: ${stderr}`);
  return line;
}

describe("a --budget that is not a positive Go duration is a usage error", () => {
  for (const bad of ["", "soon", "30", "0s", "-5m", "1h30"]) {
    test(JSON.stringify(bad), async (t) => {
      const r = await call(noDocker(t), "test", project(t), "--budget", bad);
      assert.equal(r.code, 3);
      assert.ok(r.stderr.includes("--budget"), r.stderr);
      assert.ok(!r.stderr.includes("docker CLI"), r.stderr);
    });
  }

  test("with Go's text", async (t) => {
    const r = await call(noDocker(t), "test", project(t), "--budget=1\tm");
    assert.equal(
      r.stderr,
      'js-prueffactory: --budget must be a positive duration such as 45m or 1h30m, got "1\\tm"\n',
    );
  });
});

describe("the smallest Budget is two minutes: 60 seconds of work and the 60 second reserve for the Report", () => {
  const text =
    "js-prueffactory: the Budget must be at least 2m; 60s of it are kept for writing the Report\n";

  for (const small of ["500ms", "1ns", "30s", "90s", "119s", "119999ms"]) {
    test(`${small} is a usage error, before any other work`, async (t) => {
      const reportDir = join(tempDir(t), "report");
      const r = await call(
        noDocker(t),
        "test",
        project(t),
        "--output-dir",
        reportDir,
        "--budget",
        small,
      );
      assert.equal(r.code, 3);
      assert.equal(r.stderr, text);
      assert.equal(r.stdout, "");
      assert.ok(!existsSync(reportDir), "the Run claimed its report folder");
    });
  }

  test("benchmark refuses it the same way", async (t) => {
    const r = await call(
      noDocker(t),
      "benchmark",
      project(t),
      "--budget",
      "500ms",
    );
    assert.equal(r.code, 3);
    assert.equal(r.stderr, text);
  });

  for (const [flag, want] of [
    ["2m", "budget 2m0s (flag)"],
    ["120s", "budget 2m0s (flag)"],
    ["120000ms", "budget 2m0s (flag)"],
    ["121s", "budget 2m1s (flag)"],
  ] as const) {
    test(`${flag} is accepted`, async (t) => {
      const r = await call(noDocker(t), "test", project(t), "--budget", flag);
      assert.ok(budgetLine(r.stderr).includes(want), r.stderr);
      assert.ok(!r.stderr.includes("must be at least"), r.stderr);
    });
  }

  test("the minimum is the reserve plus the work time of the table of limits, so that a test can shorten both", async (t) => {
    const limits = { reserveMs: 2_000, minimumWorkMs: 1_000 };
    const small = await runMain(["test", project(t), "--budget", "2900ms"], {
      env: noDocker(t),
      limits,
    });
    assert.equal(small.exitCode, 3);
    assert.equal(
      small.stderr.toString("utf8"),
      "js-prueffactory: the Budget must be at least 3s; 2s of it are kept for writing the Report\n",
    );
    const ok = await runMain(["test", project(t), "--budget", "3s"], {
      env: noDocker(t),
      limits,
    });
    assert.ok(
      budgetLine(ok.stderr.toString("utf8")).includes("budget 3s (flag)"),
    );
  });

  test("a minimum that is not a whole second is written in milliseconds", async (t) => {
    const r = await runMain(["test", project(t), "--budget", "1s"], {
      env: noDocker(t),
      limits: { reserveMs: 1_500, minimumWorkMs: 250 },
    });
    assert.equal(r.exitCode, 3);
    assert.equal(
      r.stderr.toString("utf8"),
      "js-prueffactory: the Budget must be at least 1750ms; 1500ms of it are kept for writing the Report\n",
    );
  });

  test("the default Budget and the default of --fast lie above the minimum", () => {
    const minimum =
      BigInt(defaultLimits.reserveMs + defaultLimits.minimumWorkMs) *
      1_000_000n;
    assert.equal(minimum, 120_000_000_000n);
    assert.ok(fastBudget > minimum);
    assert.ok(defaultBudget > minimum);
  });
});

test("the Budget defaults to two hours and accepts Go durations", async (t) => {
  const dir = project(t);
  const cases: [string[], string][] = [
    [[], "budget 2h0m0s (default)"],
    [["--budget", "45m"], "budget 45m0s (flag)"],
    [["--budget", "1h30m"], "budget 1h30m0s (flag)"],
    [["--budget", "1.5h"], "budget 1h30m0s (flag)"],
    [["--budget", "150s"], "budget 2m30s (flag)"],
    [["-budget=+2h0.5s"], "budget 2h0m0.5s (flag)"],
    [["--budget", "600h"], "budget 600h0m0s (flag)"],
  ];
  for (const [args, want] of cases) {
    const r = await call(noDocker(t), "test", dir, ...args);
    assert.match(
      budgetLine(r.stderr),
      new RegExp(
        `^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ ${want.replaceAll("(", "\\(").replaceAll(")", "\\)")}$`,
      ),
      `args ${args.join(" ")}`,
    );
  }
});

describe("--fast gives a 30-minute default Budget and an explicit --budget wins", () => {
  const cases: [string, string[], string][] = [
    ["fast alone", ["--fast"], "budget 30m0s (fast_default)"],
    ["fast before the flag", ["--fast", "--budget", "3h"], "budget 3h0m0s (flag)"],
    ["fast after the flag", ["--budget", "10m", "--fast"], "budget 10m0s (flag)"],
  ]; // prettier-ignore
  for (const [name, args, want] of cases) {
    test(name, async (t) => {
      const r = await call(noDocker(t), "test", project(t), ...args);
      assert.ok(budgetLine(r.stderr).includes(want), r.stderr);
    });
  }
  test("benchmark takes the same flag", async (t) => {
    const r = await call(noDocker(t), "benchmark", project(t), "--fast");
    assert.ok(
      budgetLine(r.stderr).includes("budget 30m0s (fast_default)"),
      r.stderr,
    );
  });
});

describe("a CI_JOB_TIMEOUT shorter than the Budget shrinks it by five minutes", () => {
  // CI_JOB_TIMEOUT in seconds, as GitLab sets it.
  const cases: [string, string, string[], string][] = [
    ["the job has less left than the default Budget needs", "7200", [], "budget 1h55m0s (ci_job_timeout)"],
    ["room for the default Budget and the margin", "7500", [], "budget 2h0m0s (default)"],
    ["shorter than the default", "3600", [], "budget 55m0s (ci_job_timeout)"],
    ["shorter than the fast default", "1500", ["--fast"], "budget 20m0s (ci_job_timeout)"],
    ["longer than the fast default", "3600", ["--fast"], "budget 30m0s (fast_default)"],
    ["shorter than a flag", "3600", ["--budget", "3h"], "budget 55m0s (ci_job_timeout)"],
    ["longer than the flag", "7200", ["--budget", "10m"], "budget 10m0s (flag)"],
    ["not set", "", [], "budget 2h0m0s (default)"],
    ["with a sign and white space, as strconv.ParseInt after TrimSpace", " +3600\n", [], "budget 55m0s (ci_job_timeout)"],
  ]; // prettier-ignore
  for (const [name, env, args, want] of cases) {
    test(name, async (t) => {
      const r = await call(
        noDocker(t, { CI_JOB_TIMEOUT: env }),
        "test",
        project(t),
        ...args,
      );
      assert.ok(budgetLine(r.stderr).includes(want), r.stderr);
    });
  }
});

// secondsAgo is CI_JOB_STARTED_AT as GitLab writes it, that many seconds
// before now.
function secondsAgo(seconds: number): string {
  return new Date(Date.now() - seconds * 1000)
    .toISOString()
    .replace(/\.\d+Z$/, "Z");
}

// budgetText returns what the Budget line says between "budget " and the
// source in brackets.
function budgetText(stderr: string): { value: string; source: string } {
  const m = /budget (\S+) \((\w+)\)$/.exec(budgetLine(stderr));
  assert.ok(m !== null, stderr);
  return { value: m[1] ?? "", source: m[2] ?? "" };
}

describe("a CI_JOB_TIMEOUT counts from the start of the job", () => {
  // The clock moves while a test runs, so a job that started ten minutes ago
  // has used a little over ten minutes: the Budget is 45 minutes minus that
  // little, in whole seconds.
  const fortyFiveMinutes = /^(44m5\ds|44m4\ds|45m0s)$/;

  test("a job that started ten minutes ago has 45 minutes, not 55", async (t) => {
    const r = await call(
      noDocker(t, {
        CI_JOB_TIMEOUT: "3600",
        CI_JOB_STARTED_AT: secondsAgo(600),
      }),
      "test",
      project(t),
    );
    const b = budgetText(r.stderr);
    assert.match(b.value, fortyFiveMinutes, r.stderr);
    assert.equal(b.source, "ci_job_timeout");
    assert.ok(!r.stderr.includes("CI_JOB_STARTED_AT"), r.stderr);
  });

  test("a --budget smaller than the time left wins and names the flag", async (t) => {
    const r = await call(
      noDocker(t, {
        CI_JOB_TIMEOUT: "3600",
        CI_JOB_STARTED_AT: secondsAgo(600),
      }),
      "test",
      project(t),
      "--budget",
      "10m",
    );
    assert.ok(budgetLine(r.stderr).includes("budget 10m0s (flag)"), r.stderr);
  });

  test("a --budget larger than the time left loses to the job timeout", async (t) => {
    const r = await call(
      noDocker(t, {
        CI_JOB_TIMEOUT: "3600",
        CI_JOB_STARTED_AT: secondsAgo(600),
      }),
      "test",
      project(t),
      "--budget",
      "3h",
    );
    const b = budgetText(r.stderr);
    assert.match(b.value, fortyFiveMinutes, r.stderr);
    assert.equal(b.source, "ci_job_timeout");
  });

  test("a job that started long ago and has under seven minutes left is refused with the numbers", async (t) => {
    const r = await call(
      noDocker(t, {
        CI_JOB_TIMEOUT: "3600",
        CI_JOB_STARTED_AT: secondsAgo(3300),
      }),
      "test",
      project(t),
    );
    assert.equal(r.code, 3);
    assert.match(
      r.stderr,
      /js-prueffactory: CI_JOB_TIMEOUT is 1h0m0s, the job has already used 5\d?m\d+s, the margin is 5m0s: the Run would have less than the smallest Budget of 2m\n$/,
    );
  });

  test("a start time with an offset is read as that moment", async (t) => {
    const at = new Date(Date.now() - 600_000);
    const withOffset = new Date(at.getTime() + 2 * 3_600_000)
      .toISOString()
      .replace(/\.\d+Z$/, "+02:00");
    const r = await call(
      noDocker(t, { CI_JOB_TIMEOUT: "3600", CI_JOB_STARTED_AT: withOffset }),
      "test",
      project(t),
    );
    assert.match(budgetText(r.stderr).value, fortyFiveMinutes, r.stderr);
  });

  describe("a start time that is missing, unreadable or in the future counts from the start of the Run, and one line says so", () => {
    const cases: [string, string][] = [
      ["missing", ""],
      ["not a time", "yesterday"],
      ["a date without a time", "2026-11-12"],
      ["a month that does not exist", "2026-13-01T10:00:00Z"],
      ["in the future", "2999-01-01T00:00:00Z"],
    ];
    for (const [name, value] of cases) {
      test(name, async (t) => {
        const r = await call(
          noDocker(t, { CI_JOB_TIMEOUT: "3600", CI_JOB_STARTED_AT: value }),
          "test",
          project(t),
        );
        assert.ok(
          budgetLine(r.stderr).includes("budget 55m0s (ci_job_timeout)"),
          r.stderr,
        );
        const lines = r.stderr
          .split("\n")
          .filter((l) => l.includes("CI_JOB_STARTED_AT"));
        assert.equal(lines.length, 1, r.stderr);
        assert.match(
          lines[0] ?? "",
          /Z warning: CI_JOB_STARTED_AT(?: is not set|=".*" is (?:not a time|in the future)), counting CI_JOB_TIMEOUT from the start of this Run$/,
        );
      });
    }
  });

  test("without CI_JOB_TIMEOUT a start time changes nothing and is not mentioned", async (t) => {
    const r = await call(
      noDocker(t, { CI_JOB_STARTED_AT: secondsAgo(600) }),
      "test",
      project(t),
    );
    assert.ok(budgetLine(r.stderr).includes("budget 2h0m0s (default)"));
    assert.ok(!r.stderr.includes("CI_JOB_STARTED_AT"), r.stderr);
  });
});

describe("a CI_JOB_TIMEOUT that leaves less than the smallest Budget after the margin is a usage error", () => {
  const refused = (timeout: string, used = "0s"): string =>
    `CI_JOB_TIMEOUT is ${timeout}, the job has already used ${used}, the margin is 5m0s: the Run would have less than the smallest Budget of 2m`;
  const cases: [string, string][] = [
    // 300 and 301 are refused alike: no special case for five minutes.
    ["300", refused("5m0s")],
    ["301", refused("5m1s")],
    ["419", refused("6m59s")],
    ["120", refused("2m0s")],
    // Go multiplies the seconds as int64 and wraps around.
    ["9223372037", refused("-2562047h47m16.709551616s")],
  ];
  for (const [value, want] of cases) {
    test(value, async (t) => {
      const r = await call(
        noDocker(t, { CI_JOB_TIMEOUT: value }),
        "test",
        project(t),
      );
      assert.equal(r.code, 3);
      assert.ok(r.stderr.endsWith(`js-prueffactory: ${want}\n`), r.stderr);
      assert.ok(!r.stderr.includes("docker CLI"), r.stderr);
    });
  }

  test("a timeout that leaves exactly two minutes is accepted", async (t) => {
    const r = await call(
      noDocker(t, { CI_JOB_TIMEOUT: "420" }),
      "test",
      project(t),
    );
    assert.ok(
      budgetLine(r.stderr).includes("budget 2m0s (ci_job_timeout)"),
      r.stderr,
    );
  });

  test("the same minimum applies after the time the job has used", async (t) => {
    const r = await call(
      noDocker(t, {
        CI_JOB_TIMEOUT: "1000",
        CI_JOB_STARTED_AT: secondsAgo(600),
      }),
      "test",
      project(t),
    );
    assert.equal(r.code, 3);
    assert.match(
      r.stderr,
      /CI_JOB_TIMEOUT is 16m40s, the job has already used 10m/,
    );
  });

  test("the minimum is the reserve plus the work time of the table of limits", async (t) => {
    const r = await runMain(["test", project(t)], {
      env: noDocker(t, { CI_JOB_TIMEOUT: "302" }),
      limits: { reserveMs: 2_000, minimumWorkMs: 1_000 },
    });
    assert.equal(r.exitCode, 3);
    assert.ok(
      r.stderr.toString("utf8").endsWith("the smallest Budget of 3s\n"),
      r.stderr.toString("utf8"),
    );
  });
});

describe("an unreadable CI_JOB_TIMEOUT is ignored with a warning", () => {
  for (const value of ["soon", "-5", "0", "1_000", "9223372036854775808"]) {
    test(JSON.stringify(value), async (t) => {
      const r = await call(
        noDocker(t, { CI_JOB_TIMEOUT: value }),
        "test",
        project(t),
      );
      assert.ok(
        budgetLine(r.stderr).includes("budget 2h0m0s (default)"),
        r.stderr,
      );
      const lines = r.stderr.split("\n");
      assert.match(
        lines[0] ?? "",
        new RegExp(
          `Z warning: ignoring CI_JOB_TIMEOUT=${JSON.stringify(value)}, it is not a number of seconds$`,
        ),
      );
    });
  }
});
