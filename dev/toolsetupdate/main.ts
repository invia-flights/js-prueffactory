// Command toolsetupdate refreshes the pinned toolset table: it resolves the
// multi-arch index digest of every pinned image, refuses an image that lacks
// a linux/arm64 or linux/amd64 entry, refreshes the checksums of the release
// archives (the Helm binary) and of plain files such as the Kubernetes
// schemas, and rewrites the TypeScript sources of internal/toolset in place.
// Tags and versions stay; only digests and checksums move, so the result is
// a diff of the table that the normal test suite then checks. Raising a
// version is a maintainer's edit of the tag or URL before running the
// command.
//
// The npm tools are not touched: their integrity comes from the tool
// lockfile, which `npm install --package-lock-only --ignore-scripts`
// regenerates in internal/toolset/npm.
//
// Run it from the repository root with network access:
//
//   node dev/toolsetupdate/main.ts [-dry-run] [-dir internal/toolset]
//
// The files are written all or none: every changed file goes to a temporary
// name first and the renames come last. A failing step removes the temporary
// files, says that nothing changed and exits with 1; a rename that fails after
// others succeeded names the files replaced and the files not replaced. A
// -dir that does not exist or holds no toolset is an error with exit code 2.
// A run lists every file it wrote ("wrote <path>"); -dry-run lists the same
// files ("would write <path>") and writes none.
//
// It is maintainer tooling and not part of the package.
import { join } from "node:path";
import process from "node:process";
import type { Writable } from "node:stream";

import { ErrHelp, FlagSet } from "../../internal/gocompat/flag.ts";
import { isEntryScript } from "../entry_script.ts";
import { ReleaseServer } from "./checksum.ts";
import { type Fetch, Registry } from "./registry.ts";
import {
  changeString,
  type FileOps,
  nodeFiles,
  NoToolsetError,
  type Sources,
  update,
  WriteError,
} from "./update.ts";
import { errorMessage } from "../../internal/gocompat/errors.ts";

// usage is what Go's flag package prints for the command's FlagSet.
const usage = `Usage of toolsetupdate:
  -dir string
    \tfolder of the toolset table (default "internal/toolset")
  -dry-run
    \tlist the changes without writing them
`;

/** run runs the command and returns its exit code: 0, 1 (failed) or 2 (usage or no toolset). */
export async function run(
  signal: AbortSignal,
  args: readonly string[],
  stdout: Writable,
  stderr: Writable,
  src: Sources,
  files: FileOps = nodeFiles,
): Promise<number> {
  const flags = new FlagSet();
  const dir = flags.string("dir", "internal/toolset");
  const dry = flags.bool("dry-run", false);
  try {
    flags.parse(args);
  } catch (err) {
    if (err !== ErrHelp) {
      stderr.write(`${errorMessage(err)}\n`);
    }
    stderr.write(usage);
    return 2;
  }
  let changes;
  try {
    changes = await update(signal, dir.value, src, !dry.value, files);
  } catch (err) {
    if (err instanceof NoToolsetError) {
      stderr.write(`toolsetupdate: ${err.message}\n`);
      return 2;
    }
    if (err instanceof WriteError) {
      stderr.write(err.report());
      return 1;
    }
    stderr.write(`toolsetupdate: nothing was written:\n${errorMessage(err)}\n`);
    return 1;
  }
  for (const c of changes) {
    stdout.write(changeString(c) + "\n");
  }
  // The files of the table that change, in the order of their first change.
  for (const f of new Set(changes.map((c) => c.file))) {
    stdout.write(
      `${dry.value ? "would write" : "wrote"} ${join(dir.value, f)}\n`,
    );
  }
  if (changes.length === 0) {
    stdout.write("the table is up to date\n");
  } else if (dry.value) {
    stdout.write(`${String(changes.length)} values would change\n`);
  } else {
    stdout.write(
      `${String(changes.length)} values rewritten; review the diff and run the test suite\n`,
    );
  }
  return 0;
}

/** liveSources are the registries and release servers on the network. */
export function liveSources(fetch: Fetch): Sources {
  const registry = new Registry({ fetch });
  const releases = new ReleaseServer({ fetch });
  return {
    imageDigest: (signal, repo, tag) => registry.indexDigest(signal, repo, tag),
    checksum: (signal, url) => releases.checksum(signal, url),
    fileChecksum: (signal, url) => releases.fileChecksum(signal, url),
  };
}

// timed is fetch with the 60-second limit of the Go command's HTTP client.
const timed: Fetch = (input, init) =>
  globalThis.fetch(input, {
    ...init,
    signal: AbortSignal.any([
      ...(init?.signal ? [init.signal] : []),
      AbortSignal.timeout(60_000),
    ]),
  });

if (isEntryScript(import.meta.url, process.argv[1])) {
  const controller = new AbortController();
  process.once("SIGINT", () => {
    controller.abort();
  });
  process.exitCode = await run(
    controller.signal,
    process.argv.slice(2),
    process.stdout,
    process.stderr,
    liveSources(timed),
  );
}
