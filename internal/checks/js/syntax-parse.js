"use strict";
// Embedded helper of the syntax.parse Check. It runs `node --check` on every
// listed file, as many files at a time as its container has CPUs, and prints
// one JSON line per result on stdout as soon as it has it, so that the host
// keeps the lines written so far when the Check's time limit or the Budget
// ends. It reads the file list from the JSON file named by argv[2]; paths are
// literal, never globs.
//
// Input:  { root, display_prefix, cpus?, files: [{ path }] }
// Output, one JSON document per line:
//   { node_version }                                   first line
//   { path, state: "ok" }                              a file that parses
//   { path, state: "failed", line, column, rule, message, output }
//   { path, state: "error", message }                  node --check could not run
//   { done: true }                                     last line
// The lines of the files come in the order the checks finish, not in the order
// of the list. A line is written whole and ends with "\n"; the host ignores a
// last line without one.

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The limits of one `node --check` call and of what is read of its error
// output.
const checkTimeoutMs = 60000;
const maxStderrBytes = 1 << 20;
// How much of a line of the output of a failure is kept on each side of the
// error column. A minified file has one line of megabytes.
const columnReach = 800;
const maxMessageChars = 1000;

const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));

function emit(doc) {
  process.stdout.write(JSON.stringify(doc) + "\n");
}

// parallelism is the number of files checked at a time: the CPUs of the
// container, and no more than the host says the container was given.
function parallelism() {
  let n = os.availableParallelism();
  if (typeof input.cpus === "number" && input.cpus > 0) {
    n = Math.min(n, Math.ceil(input.cpus));
  }
  return Math.max(1, n);
}

async function main() {
  emit({ node_version: process.version });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "jspf-syntax-"));
  try {
    let next = 0;
    const worker = async (slot) => {
      // The child writes its error output to a file: a pipe may lose what is
      // still unwritten when the child exits (a line of 100 KiB on macOS).
      const errFile = path.join(scratch, "stderr-" + slot);
      while (next < input.files.length) {
        const file = input.files[next++];
        emit(await checkFile(file, errFile));
      }
    };
    const n = Math.min(parallelism(), Math.max(1, input.files.length));
    await Promise.all(Array.from({ length: n }, (_, slot) => worker(slot)));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  emit({ done: true });
}

// checkFile runs `node --check` on one file and returns its result line.
async function checkFile(file, errFile) {
  const abs = path.join(input.root, file.path);
  const shown = input.display_prefix + file.path;
  const errFd = fs.openSync(errFile, "w");
  let ended;
  try {
    ended = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["--check", abs], {
        stdio: ["ignore", "ignore", errFd],
        timeout: checkTimeoutMs,
        // Nothing else sends SIGTERM to a child: it marks a timeout.
        killSignal: "SIGTERM",
      });
      child.once("error", (error) => resolve({ error }));
      child.once("close", (status, signal) => resolve({ status, signal }));
    });
  } finally {
    fs.closeSync(errFd);
  }
  if (ended.error || ended.status === null) {
    let message;
    if (ended.error) {
      message = String(ended.error.message);
    } else if (ended.signal === "SIGTERM") {
      message = "node --check ran longer than 60 seconds (ETIMEDOUT)";
    } else {
      message = "terminated by signal " + ended.signal;
    }
    return { path: shown, state: "error", message };
  }
  if (ended.status === 0) return { path: shown, state: "ok" };
  return describe(shown, abs, readStderr(errFile));
}

// readStderr reads the error output of a child, at most maxStderrBytes of it:
// the first lines and the last lines when it is longer. The error output of a
// file with one very long line holds that line whole.
function readStderr(errFile) {
  const fd = fs.openSync(errFile, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const read = (length, position) => {
      const buf = Buffer.alloc(length);
      const got = fs.readSync(fd, buf, 0, length, position);
      return buf.subarray(0, got).toString("utf8");
    };
    if (size <= maxStderrBytes)
      return { text: read(size, 0), size, cut: false };
    const head = read(maxStderrBytes >> 4, 0);
    const tail = read(maxStderrBytes >> 1, size - (maxStderrBytes >> 1));
    return { text: head, tail, size, cut: true };
  } finally {
    fs.closeSync(fd);
  }
}

// errorLineIndex finds the line that names the error in the last lines of an
// error output: the last line that is neither empty, a stack frame nor the
// Node.js version.
function errorLineIndex(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l.trim() === "" || /^\s+at /.test(l) || /^Node\.js v/.test(l)) continue;
    return /^[A-Za-z]*Error: /.test(l) ? i : -1;
  }
  return -1;
}

// describe turns the error output of a failed `node --check` into a result
// line. The error output looks like:
//
//   /abs/file.js:3
//   const x = ;
//             ^
//
//   SyntaxError: Unexpected token ';'
//       at ...
//   Node.js v24.0.0
//
// The message comes from the last lines and the position from the first three.
// V8 leaves the caret out for an error beyond column 1,000 or so of a line;
// the column is then 0, as for a file that is not there.
function describe(shown, abs, stderr) {
  let lines;
  let column = 0;
  let line = 0;
  if (stderr.cut) {
    // Only the first and the last lines are known. The source line is cut,
    // but the first columns, which the caret line can point to, are there.
    const first = stderr.text.split("\n");
    const rest = stderr.tail.split("\n").slice(1);
    const at = errorLineIndex(rest);
    lines =
      at >= 2
        ? [first[0], first[1] || "", ...rest.slice(at - 2)]
        : [first[0], "(" + stderr.size + " bytes of output, cut)", ...rest];
  } else {
    lines = stderr.text.split("\n");
  }
  const head = lines[0] || "";
  const m = /:(\d+)$/.exec(head);
  if (m && head.startsWith(abs)) {
    line = Number(m[1]);
    const source = lines[1] || "";
    const caret = lines[2] || "";
    const caretAt = caret.indexOf("^");
    if (caretAt >= 0) {
      column = Array.from(source.slice(0, caretAt)).length + 1;
    }
  }
  let rule = "SyntaxError";
  let message = "";
  const e = errorLineIndex(lines);
  if (e >= 0) {
    const parts = /^([A-Za-z]*Error): (.*)$/.exec(lines[e]);
    if (parts) {
      rule = parts[1];
      message = parts[2];
    }
  }
  if (message === "") {
    for (const l of lines) {
      const parts = /^([A-Za-z]*Error): (.*)$/.exec(l);
      if (parts) {
        rule = parts[1];
        message = parts[2];
        break;
      }
    }
  }
  if (message.length > maxMessageChars)
    message = message.slice(0, maxMessageChars);
  const output = cutLongLines(
    lines
      .filter((l) => !/^\s+at /.test(l) && !/^Node\.js v/.test(l))
      .map((l) => l.split(abs).join(shown)),
    column,
  )
    .join("\n")
    .trim();
  return { path: shown, state: "failed", line, column, rule, message, output };
}

// cutLongLines keeps at most columnReach characters on each side of the error
// column of the source line and of the caret line below it, and the start of
// any other long line.
function cutLongLines(lines, column) {
  const out = lines.slice();
  const long = (l) => l.length > 2 * columnReach + 6;
  if (column > 0 && long(out[1] || "")) {
    const chars = Array.from(out[1]);
    const start = Math.max(0, column - 1 - columnReach);
    const end = Math.min(chars.length, column - 1 + columnReach);
    const pad = (start > 0 ? 3 : 0) + (column - 1 - start);
    const carets = (out[2] || "").trim();
    out[1] =
      (start > 0 ? "..." : "") +
      chars.slice(start, end).join("") +
      (end < chars.length ? "..." : "");
    out[2] = " ".repeat(pad) + carets.slice(0, columnReach);
  }
  return out.map((l) => (long(l) ? l.slice(0, 2 * columnReach) + "..." : l));
}

main().catch((err) => {
  process.stderr.write(String((err && err.stack) || err) + "\n");
  process.exitCode = 1;
});
