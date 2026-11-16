// --only, --exclude and --fast on the command line, and the options and the
// output of list-checks.
import type { Writable } from "node:stream";

import "../checks/all.ts";
import { catalog, type Entry } from "../checks/catalog.ts";
import { implementation } from "../checks/check.ts";
import { list } from "../checks/listing.ts";
import { resolveFast } from "../checks/selection.ts";
import { releaseTargetIndex } from "../checks/target_index.ts";
import { scanTargets } from "../checks/target_scan.ts";
import { discoverAsync } from "../discovery/discovery.ts";
import { plan } from "../engine/plan.ts";
import { plannedPrerequisites } from "../engine/prerequisites.ts";
import { quote } from "../gocompat/fmt.ts";
import { listChecksJSON, listChecksMarkdown } from "../render/listchecks.ts";
import { ExitInterrupted, ExitOK } from "../resultset/exitcode.ts";
import type { Options } from "./options.ts";
import { resolveOriginal } from "./paths.ts";
import { failureExit } from "./internal_error.ts";
import { usageError } from "./usage.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { turnOfTheEventLoop } from "../pace/pace.ts";

// catalogEntries is the Catalog the command line resolves against. Tests
// replace it through useCatalog.
let catalogEntries: () => Entry[] = catalog;

/**
 * useCatalog makes the command line resolve Selections against entries and
 * returns the function that restores the real Catalog (Go's UseCatalog, a
 * test hook: the real Catalog marks Checks for --fast before they are
 * implemented, so the --fast rules need a Catalog in which they are).
 */
export function useCatalog(entries: Entry[]): () => void {
  const previous = catalogEntries;
  catalogEntries = () => entries;
  return () => {
    catalogEntries = previous;
  };
}

/** currentCatalog is the Catalog the command line resolves against. */
export function currentCatalog(): Entry[] {
  return catalogEntries();
}

/**
 * validateSelection resolves --only, --exclude and --fast against the
 * Catalog. It runs before Docker is contacted, so a typo never starts a Run.
 */
export function validateSelection(o: Options): void {
  try {
    o.selection = resolveFast(catalogEntries(), o.only, o.exclude, o.fast);
  } catch (err) {
    throw usageError(errorMessage(err));
  }
}

/**
 * validateListChecks checks the options of list-checks: --format is markdown
 * (the default) or json, and the flags that belong to Runs are refused.
 */
export function validateListChecks(o: Options): void {
  for (const name of ["output-dir", "budget"]) {
    if (o.set.has(name)) {
      throw usageError(
        `--${name} does not apply to list-checks, which writes no files and starts no Run`,
      );
    }
  }
  if (!o.set.has("format")) {
    o.formatRaw = "markdown";
  } else if (o.formatRaw !== "markdown" && o.formatRaw !== "json") {
    throw usageError(
      `--format must be markdown or json for list-checks, got ${quote(o.formatRaw)}`,
    );
  }
  validateSelection(o);
}

/**
 * runListChecks prints the Catalog and what applies to the project. It uses
 * Discovery only: no Docker, no files written. Its output may go into a pipe:
 * a reader that closes the pipe ends the output quietly with exit code 0, and
 * an interrupt ends it at once with 130.
 */
export async function runListChecks(
  opts: Options,
  stdout: Writable,
  stderr: Writable,
  signal: AbortSignal,
): Promise<number> {
  // Discovery and the scan of the target files give the event loop a turn at
  // least every 50 ms and end as soon as the signal has ended; the listing
  // that follows reads answers the scan has found.
  if (signal.aborted) {
    return ExitInterrupted;
  }
  let out: Uint8Array;
  try {
    if (opts.selection === null) {
      throw new Error("the Selection was not resolved");
    }
    const original = resolveOriginal(opts.path);
    const proj = await discoverAsync(original, signal);
    let listing;
    try {
      await scanTargets(proj, signal);
      listing = list(
        proj,
        catalogEntries(),
        opts.selection,
        implementation,
        (line) => stderr.write(`js-prueffactory: ${line}\n`),
        // The plan of a Run of this Selection, which the Run itself follows.
        plannedPrerequisites(plan(proj, opts.selection)),
      );
    } finally {
      // The listing is the whole life of this project's target index.
      releaseTargetIndex(proj);
    }
    out =
      opts.formatRaw === "json"
        ? listChecksJSON(listing)
        : listChecksMarkdown(listing);
  } catch (err) {
    if (isAborted(signal)) {
      return ExitInterrupted;
    }
    // A usage error is one line; anything else is an internal error.
    return failureExit(err, stderr);
  }
  await turnOfTheEventLoop();
  return writeListing(out, stdout, signal);
}

// isAborted reads the flag through a call, so that TypeScript does not keep
// the value it had before an await.
const isAborted = (s: AbortSignal): boolean => s.aborted;

// A chunk of the listing is at most this long, so that a long listing is
// written in turns of the event loop and an interrupt is seen between them.
const chunkBytes = 32 * 1024;

// writeListing writes the listing in chunks that end at a line end. A closed
// stdout (the reader of a pipe is gone) stops the output and counts as a
// listing that was printed as far as anybody wanted it.
async function writeListing(
  out: Uint8Array,
  stdout: Writable,
  signal: AbortSignal,
): Promise<number> {
  const bytes = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  let start = 0;
  while (start < bytes.length) {
    if (signal.aborted) {
      return ExitInterrupted;
    }
    if (stdout.destroyed) {
      return ExitOK;
    }
    let end = Math.min(start + chunkBytes, bytes.length);
    if (end < bytes.length) {
      const lineEnd = bytes.lastIndexOf(0x0a, end - 1);
      if (lineEnd >= start) {
        end = lineEnd + 1;
      }
    }
    const flushed = stdout.write(bytes.subarray(start, end));
    start = end;
    if (flushed) {
      await turnOfTheEventLoop();
      continue;
    }
    const how = await waitForDrain(stdout, signal);
    if (how === "aborted") {
      // Output that waits for a reader that does not read must not keep the
      // command from ending. The process entry of the real program, whose
      // stdout cannot be destroyed, ends the process for the same reason.
      stdout.destroy();
      return ExitInterrupted;
    }
    if (how === "closed") {
      return ExitOK;
    }
  }
  return ExitOK;
}

// waitForDrain waits until the stream took what was written, was closed or
// failed, or the signal ended.
function waitForDrain(
  stream: Writable,
  signal: AbortSignal,
): Promise<"drain" | "closed" | "aborted"> {
  return new Promise((resolve) => {
    const done = (how: "drain" | "closed" | "aborted"): void => {
      stream.off("drain", onDrain);
      stream.off("close", onClose);
      stream.off("error", onClose);
      signal.removeEventListener("abort", onAbort);
      resolve(how);
    };
    const onDrain = (): void => {
      done("drain");
    };
    const onClose = (): void => {
      done("closed");
    };
    const onAbort = (): void => {
      done("aborted");
    };
    if (stream.destroyed) {
      done("closed");
      return;
    }
    if (signal.aborted) {
      done("aborted");
      return;
    }
    stream.on("drain", onDrain);
    stream.on("close", onClose);
    stream.on("error", onClose);
    signal.addEventListener("abort", onAbort);
  });
}
