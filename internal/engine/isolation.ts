// The network isolation probe, the first step of the Execution phase (Go:
// isolation.go).
import type {
  ContainerResult,
  ContainerSpec,
  Driver,
} from "../docker/driver.ts";
import { withTimeout } from "../gocompat/context.ts";
import { second } from "../gocompat/time.ts";
import {
  IsolationConfirmed,
  IsolationNotIsolated,
  IsolationNotProbed,
} from "../resultset/types.ts";
import { Alpine } from "../toolset/helm.ts";
import { imageRef } from "../toolset/toolset.ts";
import type { RunState } from "./engine.ts";
import { errorMessage } from "../gocompat/errors.ts";

/**
 * isolationControlScript runs in the pinned Alpine image on Docker's default
 * bridge, the one network of the Run that has a route out. It makes the same
 * connection attempt as the probe, so that a host that reaches no public
 * address anyway cannot make a blocked network look isolated.
 */
const isolationControlScript = `if nc -w 3 -z 1.1.1.1 443; then echo CONNECTED; else echo BLOCKED; fi`;

/**
 * isolationProbeScript runs in the pinned Alpine image on the Run's internal
 * network. It first proves that its own nc, timeout and nslookup work, by
 * connecting to a listener of its own on the loopback interface, so that a
 * broken client can never look like a blocked network. Then it tries one
 * outbound TCP connection to a public address with a three-second timeout and
 * asks Docker's resolver for a public name, in three tries of at most three
 * seconds, because Docker Engine before 25.0.5 forwards lookups from internal
 * networks. It prints what happened.
 */
const isolationProbeScript = `nc -l -p 18080 -w 5 >/dev/null 2>&1 &
i=0
until nc -w 1 -z 127.0.0.1 18080; do
  i=$((i+1))
  if [ "$i" -ge 20 ]; then echo PROBE_BROKEN; exit 0; fi
  sleep 0.2
done
command -v nslookup >/dev/null 2>&1 || { echo PROBE_BROKEN; exit 0; }
command -v timeout >/dev/null 2>&1 || { echo PROBE_BROKEN; exit 0; }
if nc -w 3 -z 1.1.1.1 443; then echo CONNECTED; else echo BLOCKED; fi
answered=0
try=0
while [ "$try" -lt 3 ]; do
  try=$((try+1))
  if timeout 3 nslookup example.com >/dev/null 2>&1; then answered=1; break; fi
done
if [ "$answered" -eq 1 ]; then echo DNS_ANSWERED; else echo DNS_FAILED; fi`;

/** IsolationCause is a way in which the internal network let traffic out. */
export type IsolationCause = "tcp" | "dns";

/** IsolationReading is what the probe container on the internal network showed. */
export interface IsolationReading {
  readonly status: string;
  /** causes are the ways out the probe found; not empty only for "not_isolated". */
  readonly causes: readonly IsolationCause[];
}

function outputLines(c: Pick<ContainerResult, "stdout">): ReadonlySet<string> {
  return new Set(
    c.stdout
      .toString("latin1")
      .split("\n")
      .map((l) => l.trim()),
  );
}

/** one is the only one of two words in the output, or null when it is both or neither. */
function one<A extends string, B extends string>(
  out: ReadonlySet<string>,
  a: A,
  b: B,
): A | B | null {
  const hasA = out.has(a);
  const hasB = out.has(b);
  if (hasA === hasB) {
    return null;
  }
  return hasA ? a : b;
}

/**
 * readIsolationProbe turns what the probe container on the internal network
 * printed into an isolation status. A connection that succeeded or a lookup
 * that got an answer is "not_isolated" with its cause. "confirmed" needs a
 * connection that failed and a lookup that failed, both printed. Anything it
 * cannot read as one clear answer is "not_probed". Whether "confirmed" holds
 * also depends on the control, see probeIsolation.
 */
export function readIsolationProbe(
  c: Pick<ContainerResult, "exitCode" | "stdout">,
): IsolationReading {
  if (c.exitCode !== 0) {
    return { status: IsolationNotProbed, causes: [] };
  }
  const out = outputLines(c);
  const tcp = one(out, "CONNECTED", "BLOCKED");
  const dns = one(out, "DNS_ANSWERED", "DNS_FAILED");
  const causes: IsolationCause[] = [];
  if (tcp === "CONNECTED") {
    causes.push("tcp");
  }
  if (dns === "DNS_ANSWERED") {
    causes.push("dns");
  }
  if (causes.length > 0) {
    return { status: IsolationNotIsolated, causes };
  }
  if (tcp === "BLOCKED" && dns === "DNS_FAILED") {
    return { status: IsolationConfirmed, causes };
  }
  return { status: IsolationNotProbed, causes };
}

/**
 * readIsolationControl turns what the control container on the default bridge
 * printed into whether it connected, or null when it gave no clear answer.
 */
export function readIsolationControl(
  c: Pick<ContainerResult, "exitCode" | "stdout">,
): "connected" | "blocked" | null {
  if (c.exitCode !== 0) {
    return null;
  }
  const tcp = one(outputLines(c), "CONNECTED", "BLOCKED");
  if (tcp === null) {
    return null;
  }
  return tcp === "CONNECTED" ? "connected" : "blocked";
}

/** notIsolatedMessage is the Limitation text of a probe that got out. */
function notIsolatedMessage(causes: readonly IsolationCause[]): string {
  const ways: string[] = [];
  if (causes.includes("tcp")) {
    ways.push("opened an outbound TCP connection to a public address");
  }
  if (causes.includes("dns")) {
    ways.push(
      "got an answer to the lookup of a public name (Docker Engine before 25.0.5 and 26.0 forwards lookups from internal networks)",
    );
  }
  return (
    `A container on the Run's internal Docker network ${ways.join(" and ")}, so the Execution phase ` +
    `was not isolated. A passing test may have reached the internet. Cause: ${causes.join(", ")}.`
  );
}

/**
 * runProbeContainer runs one container of the probe, or returns null and says
 * why it could not (nothing is said for a Run that was interrupted).
 */
async function runProbeContainer(
  r: RunState,
  signal: AbortSignal,
  drv: Driver,
  spec: ContainerSpec,
): Promise<ContainerResult | null> {
  const probe = withTimeout(signal, 60n * second);
  try {
    return await drv.runContainer(probe.signal, spec);
  } catch (err) {
    if (!signal.aborted) {
      r.log.print(
        `warning: the network isolation probe could not run: ${errorMessage(err)}`,
      );
    }
    return null;
  } finally {
    probe.cancel();
  }
}

/**
 * probeIsolation checks that a container on the Run's internal network
 * cannot reach the internet, because the behaviour of `--internal` on Docker
 * Desktop for Mac is unverified and Docker Engine before 25.0.5 forwards name
 * lookups from internal networks. The probe tries one TCP connection and one
 * lookup of a public name. A control, the same connection attempt from a
 * container on the default bridge, shows that the host reaches a public
 * address at all: without it a failed connection proves nothing. The Report
 * records the answer. A connection or a lookup that succeeds adds the
 * network_not_isolated Limitation and a warning on stderr, a control that
 * cannot connect adds network_isolation_not_verifiable. The Run goes on
 * either way. A probe that cannot run leaves the status at not_probed.
 */
export async function probeIsolation(
  r: RunState,
  signal: AbortSignal,
): Promise<void> {
  const drv = r.cfg.docker;
  if (drv === null) {
    return;
  }
  try {
    await drv.pull(signal, imageRef(Alpine));
  } catch (err) {
    r.log.print(
      `warning: the network isolation probe could not start: ${errorMessage(err)}`,
    );
    return;
  }
  const control = await runProbeContainer(r, signal, drv, {
    name: "isolation-control",
    image: imageRef(Alpine),
    preparation: true,
    cmd: ["sh", "-c", isolationControlScript],
    cpus: 1,
    memoryMB: 128,
  });
  if (signal.aborted) {
    return;
  }
  const c = await runProbeContainer(r, signal, drv, {
    name: "isolation-probe",
    image: imageRef(Alpine),
    network: r.network,
    cmd: ["sh", "-c", isolationProbeScript],
    cpus: 1,
    memoryMB: 128,
  });
  if (c === null) {
    return;
  }
  const reading = readIsolationProbe(c);
  r.isolation = reading.status;
  if (reading.status === IsolationNotIsolated) {
    r.log.print(
      "warning: network isolation is NOT in effect: a container on the internal network " +
        (reading.causes.includes("tcp")
          ? "reached the internet"
          : "got an answer to the lookup of a public name") +
        ", so tests could call real systems",
    );
    r.limitations.push({
      reason_code: "network_not_isolated",
      message: notIsolatedMessage(reading.causes),
      check_id: null,
      path: null,
    });
    return;
  }
  if (reading.status === IsolationConfirmed) {
    const reached = control === null ? null : readIsolationControl(control);
    if (reached === "connected") {
      r.log.print(
        "network isolation confirmed: an outbound connection and a name lookup from the internal network failed while the control on the default bridge connected",
      );
      return;
    }
    // Without a control that connected, a failure proves nothing.
    r.isolation = IsolationNotProbed;
    if (reached === "blocked") {
      r.log.print(
        "warning: network isolation could not be verified: this host reaches no public address, so the probe cannot tell an isolated network from a blocked one",
      );
      r.limitations.push({
        reason_code: "network_isolation_not_verifiable",
        message:
          "This host reaches no public address, so the probe cannot tell an isolated network from a blocked one.",
        check_id: null,
        path: null,
      });
      return;
    }
  }
  r.log.print(
    "warning: the network isolation probe gave no answer, so isolation is not confirmed",
  );
}
