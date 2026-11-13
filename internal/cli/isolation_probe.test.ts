import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  type ContainerAnswer,
  type Scenario,
} from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: what the Report and stderr say for every
// reading of the network isolation probe. The probe has two containers: the
// control on Docker's default bridge (one connection attempt to a public
// address) and the probe on the Run's internal network (the same attempt and
// the lookup of a public name). Isolation is "confirmed" only when the control
// connected and the probe's connection and lookup both failed.

const notVerifiable =
  "This host reaches no public address, so the probe cannot tell an isolated network from a blocked one.";

interface Readings {
  /** control is what the control container prints, or its whole answer. */
  control: string | Partial<ContainerAnswer>;
  /** probe is what the probe container prints, or its whole answer. */
  probe: string | Partial<ContainerAnswer>;
}

function answer(
  name: string,
  a: string | Partial<ContainerAnswer>,
): ContainerAnswer {
  const body = typeof a === "string" ? { stdout: a } : a;
  return { ...body, match: { name } };
}

async function run(
  t: TestContext,
  readings: Readings,
  extra: Scenario = {},
): Promise<StandInRun> {
  const original = copyProject(t, "typed-js-handlers");
  const r = await standInRun(
    t,
    ["test", original, "--only", "syntax.parse,security.secrets"],
    {
      ...extra,
      containers: [
        answer("isolation-control", readings.control),
        answer("isolation-probe", readings.probe),
        ...(extra.containers ?? []),
      ],
    },
  );
  assert.equal(r.code, 0, r.stderr);
  return r;
}

function isolationOf(r: StandInRun): string {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { summary: { network_isolation: string } };
  return raw.summary.network_isolation;
}

function limitationCodes(r: StandInRun): string[] {
  return r.report.limitations.map((l) => l.reason_code);
}

// --- the control ---

test("a host that reaches no public address cannot verify the isolation: not_probed and the Limitation network_isolation_not_verifiable", async (t) => {
  const r = await run(t, {
    control: "BLOCKED\n",
    probe: "BLOCKED\nDNS_FAILED\n",
  });

  assert.equal(isolationOf(r), "not_probed");
  assert.deepEqual(limitationCodes(r), ["network_isolation_not_verifiable"]);
  assert.equal(r.report.limitations[0]?.message, notVerifiable);
  assert.match(r.stderr, /warning: network isolation could not be verified/);
  assert.doesNotMatch(r.stderr, /isolation confirmed/);
});

test("the control connects from the default bridge and the probe runs on the internal network", async (t) => {
  const r = await run(t, {
    control: "CONNECTED\n",
    probe: "BLOCKED\nDNS_FAILED\n",
  });

  const creates = r.docker.lines().filter((l) => l.startsWith("create "));
  const control = creates.find((l) => l.includes("-isolation-control "));
  const probe = creates.find((l) => l.includes("-isolation-probe "));
  assert.ok(control !== undefined, creates.join("\n"));
  assert.ok(probe !== undefined, creates.join("\n"));
  assert.doesNotMatch(control, /--network/, "the control is on the bridge");
  assert.match(probe, /--network jspf-[^ ]*net /);
  assert.ok(creates.indexOf(control) < creates.indexOf(probe));
  assert.match(control, /nc -w 3 -z 1\.1\.1\.1 443/);
  assert.match(probe, /nslookup/);
});

test("a control that gives no clear answer leaves the isolation not probed, with no Limitation", async (t) => {
  for (const control of [
    { stdout: "CONNECTED\n", exit: 1 },
    { stdout: "" },
    { stdout: "CONNECTED\nBLOCKED\n" },
  ]) {
    const r = await run(t, {
      control,
      probe: "BLOCKED\nDNS_FAILED\n",
    });

    const what = JSON.stringify(control);
    assert.equal(isolationOf(r), "not_probed", what);
    assert.deepEqual(r.report.limitations, [], what);
    assert.match(r.stderr, /the network isolation probe gave no answer/, what);
    assert.doesNotMatch(r.stderr, /isolation confirmed/, what);
  }
});

test("a control container that cannot be made leaves the isolation not probed, says why and the probe still runs", async (t) => {
  const r = await run(
    t,
    { control: "CONNECTED\n", probe: "BLOCKED\nDNS_FAILED\n" },
    {
      calls: [
        {
          match: "create *-isolation-control *",
          exit: 1,
          stderr: "Error response from daemon: no such device\n",
        },
      ],
    },
  );

  assert.equal(isolationOf(r), "not_probed");
  assert.deepEqual(r.report.limitations, []);
  assert.match(
    r.stderr,
    /warning: the network isolation probe could not run: .*no such device/,
  );
  assert.ok(
    r.docker.lines().some((l) => l.includes("-isolation-probe ")),
    "the probe did not run",
  );
});

// --- the probe on the internal network ---

test("a lookup that gets an answer means that lookups leave the network: not_isolated with the cause dns", async (t) => {
  const r = await run(t, {
    control: "CONNECTED\n",
    probe: "BLOCKED\nDNS_ANSWERED\n",
  });

  assert.equal(isolationOf(r), "not_isolated");
  assert.deepEqual(limitationCodes(r), ["network_not_isolated"]);
  const message = r.report.limitations[0]?.message ?? "";
  assert.match(message, /lookup of a public name/);
  assert.match(message, /Cause: dns\.$/);
  assert.doesNotMatch(message, /TCP connection/);
  assert.match(
    r.stderr,
    /warning: network isolation is NOT in effect: .*lookup/,
  );
  assert.doesNotMatch(r.stderr, /isolation confirmed/);
});

test("a connection that succeeds is not_isolated with the cause tcp", async (t) => {
  const r = await run(t, {
    control: "CONNECTED\n",
    probe: "CONNECTED\nDNS_FAILED\n",
  });

  assert.equal(isolationOf(r), "not_isolated");
  assert.deepEqual(limitationCodes(r), ["network_not_isolated"]);
  const message = r.report.limitations[0]?.message ?? "";
  assert.match(message, /outbound TCP connection to a public address/);
  assert.match(message, /Cause: tcp\.$/);
  assert.doesNotMatch(message, /lookup/);
  assert.match(
    r.stderr,
    /warning: network isolation is NOT in effect: .*reached the internet/,
  );
});

test("a connection and a lookup that both get out name both causes", async (t) => {
  const r = await run(t, {
    control: "CONNECTED\n",
    probe: "CONNECTED\nDNS_ANSWERED\n",
  });

  assert.equal(isolationOf(r), "not_isolated");
  assert.deepEqual(limitationCodes(r), ["network_not_isolated"]);
  assert.match(r.report.limitations[0]?.message ?? "", /Cause: tcp, dns\.$/);
});

test("a lookup that gets an answer is not_isolated even when the host reaches no public address by TCP", async (t) => {
  const r = await run(t, {
    control: "BLOCKED\n",
    probe: "BLOCKED\nDNS_ANSWERED\n",
  });

  assert.equal(isolationOf(r), "not_isolated");
  assert.deepEqual(limitationCodes(r), ["network_not_isolated"]);
  assert.match(r.report.limitations[0]?.message ?? "", /Cause: dns\.$/);
});

test("a control that connects, a probe that is blocked and a lookup that fails confirm the isolation: the line on stderr, no warning, no Limitation", async (t) => {
  const r = await run(t, {
    control: "CONNECTED\n",
    probe: "BLOCKED\nDNS_FAILED\n",
  });

  assert.equal(isolationOf(r), "confirmed");
  assert.deepEqual(r.report.limitations, []);
  assert.match(r.stderr, /network isolation confirmed: an outbound/);
  assert.doesNotMatch(
    r.stderr,
    /isolation is NOT in effect|gave no answer|could not be verified/,
  );
});

// A probe that does not print one clear answer for the connection and one for
// the lookup is not a proof: neither the confirmed nor the not-isolated branch
// may take it.
for (const probe of [
  { what: "only BLOCKED", exit: 0, stdout: "BLOCKED\n" },
  { what: "BLOCKED and DNS_BROKEN", exit: 0, stdout: "BLOCKED\nDNS_BROKEN\n" },
  { what: "only DNS_FAILED", exit: 0, stdout: "DNS_FAILED\n" },
  { what: "PROBE_BROKEN", exit: 0, stdout: "PROBE_BROKEN\n" },
  { what: "nothing", exit: 0, stdout: "" },
  {
    what: "BLOCKED and CONNECTED",
    exit: 0,
    stdout: "BLOCKED\nCONNECTED\nDNS_FAILED\n",
  },
  {
    what: "DNS_FAILED and DNS_ANSWERED with the connection blocked",
    exit: 0,
    stdout: "BLOCKED\nDNS_FAILED\nDNS_ANSWERED\n",
  },
  {
    what: "a clear answer and an error exit",
    exit: 1,
    stdout: "BLOCKED\nDNS_FAILED\n",
  },
  {
    what: "a connection and an error exit",
    exit: 1,
    stdout: "CONNECTED\nDNS_ANSWERED\n",
  },
]) {
  test(`a probe that prints ${probe.what} leaves the isolation not probed and no Limitation`, async (t) => {
    const r = await run(t, { control: "CONNECTED\n", probe });

    assert.equal(isolationOf(r), "not_probed");
    assert.deepEqual(r.report.limitations, []);
    assert.match(r.stderr, /the network isolation probe gave no answer/);
    assert.doesNotMatch(
      r.stderr,
      /isolation confirmed|isolation is NOT in effect/,
    );
  });
}

test("the probe script proves its own tools before it counts a failure", async (t) => {
  const r = await run(t, {
    control: "CONNECTED\n",
    probe: "BLOCKED\nDNS_FAILED\n",
  });

  const probe = r.docker
    .lines()
    .find((l) => l.startsWith("create ") && l.includes("-isolation-probe "));
  assert.ok(probe !== undefined);
  // The loopback listener, the tool checks and the public name.
  assert.match(probe, /nc -l -p 18080/);
  assert.match(probe, /command -v nslookup/);
  assert.match(probe, /nslookup example\.com/);
});
