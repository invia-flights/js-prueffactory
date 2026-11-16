// Shared by the tests of the cut before the redaction (spec 21, tickets 07 and
// 08): the invented secret, texts that put it across the point where a Check
// cuts, and the assertion that no readable part of it is in the report folder.
import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { copyProject } from "./realrun.testutil.ts";
import type { StandInRun } from "./standin_run.testutil.ts";
import type { Full } from "./suites.testutil.ts";

// The value is invented. The prefix is the one this repository uses for fake
// keys, and the rest is put together so that no scanner reads it as a key.
export const secret = "sk_prod_" + "Zq8vK3mXw9TnB2pL7dRf";
export const envLine = `\nAPI_TOKEN=${secret}\n`;

// filler is n characters of plain words that end in a full stop.
export function filler(n: number): string {
  return n <= 0 ? "" : "ab ".repeat(Math.ceil(n / 3)).slice(0, n - 1) + ".";
}

/**
 * across is a text in which the secret begins about halfway before the point
 * that lies `fromEnd` bytes before the end of the text. A cut that keeps the
 * last `fromEnd` bytes starts in the middle of the secret.
 */
export function across(head: string, fromEnd: number): string {
  const half = Math.floor(secret.length / 2);
  return head + secret + filler(fromEnd - (secret.length - half));
}

/**
 * acrossFromStart is a text in which the secret begins `before` bytes before
 * the point that lies `at` bytes after the start of the text. A cut that
 * keeps the first `at` bytes ends in the middle of the secret.
 */
export function acrossFromStart(head: string, at: number): string {
  const half = Math.floor(secret.length / 2);
  return head + filler(at - head.length - half) + secret + " rest of the line.";
}

export function filesOf(dir: string): string[] {
  const out: string[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const p = join(d.parentPath, d.name);
    if (d.isFile()) {
      out.push(p);
    }
  }
  return out;
}

/**
 * assertNoFragment fails when any run of six bytes of the secret is in any
 * file of the report folder: the whole value and every readable half.
 */
export function assertNoFragment(r: StandInRun): void {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  const width = 6;
  const parts: string[] = [];
  for (let i = 0; i + width <= secret.length; i++) {
    parts.push(secret.slice(i, i + width));
  }
  for (const file of filesOf(r.reportDir)) {
    const text = readFileSync(file, "latin1");
    for (const part of parts) {
      assert.ok(
        !text.includes(part),
        `${file} holds "${part}" of the secret:\n${text.slice(Math.max(0, text.indexOf(part) - 80), text.indexOf(part) + 80)}`,
      );
    }
  }
}

export function reportOf(r: StandInRun): Full {
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

export function project(
  t: Parameters<typeof copyProject>[0],
  name: string,
): string {
  const dir = copyProject(t, name);
  appendFileSync(join(dir, ".env"), envLine);
  return dir;
}
