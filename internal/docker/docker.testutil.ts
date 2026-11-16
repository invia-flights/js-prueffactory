// Helpers of the driver's fast tests. The docker CLI they call is the stand-in
// docker of the test kit (../testkit/docker.testutil.ts).
import type { TestContext } from "node:test";

import {
  type Scenario,
  type StandInDocker,
  standInDocker,
} from "../testkit/docker.testutil.ts";
import { Driver, type Scope } from "./driver.ts";

export const testScope: Scope = {
  runID: "20261025T101500Z-x-aaaa",
  host: "h",
  pid: 1,
  deadline: new Date(Date.now() + 3_600_000),
};

/**
 * standInDriver is a Driver for a stand-in docker of the scenario, scoped to
 * testScope. rec is the stand-in, with the record of the calls.
 */
export function standInDriver(
  t: TestContext,
  scenario: Scenario = {},
): { d: Driver; rec: StandInDocker } {
  const rec = standInDocker(t, scenario);
  return { d: new Driver(rec.exe, undefined).withScope(testScope), rec };
}

export function envOf(m: Record<string, string>): (k: string) => string {
  return (k) => m[k] ?? "";
}

export const never = new AbortController().signal;
