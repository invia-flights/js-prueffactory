// The shebang of a file: which interpreter a script asks for. repository.shell
// selects scripts by it, and the target index keeps the answer for every file
// of a Run, so that a project of many files is read once.
import { base } from "../gocompat/path.ts";
import { fields } from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import { readGuarded } from "./readcap.ts";

// shellDialects are the dialects ShellCheck accepts that a shebang can name.
const shellDialects = new Set(["sh", "bash", "dash", "ksh"]);

/** shellOf returns the dialect ShellCheck reads an interpreter as, or "" for any other. */
export function shellOf(interpreter: string): string {
  return shellDialects.has(interpreter) ? interpreter : "";
}

/** shebangShell returns the shell a file's shebang names, or "". */
export function shebangShell(root: string, rel: string): string {
  return shellOf(shebangInterpreter(root, rel));
}

/**
 * shebangInterpreter returns the name of the interpreter the first line of a
 * file asks for, directly (`#!/bin/zsh`) or as the first word after env that
 * is no option and no assignment, or "" for a file without a shebang or with
 * a shebang that names no interpreter.
 */
export function shebangInterpreter(root: string, rel: string): string {
  const read = readGuarded(root, rel, { limit: 256, over: "truncate" });
  if (read.kind !== "ok") {
    return "";
  }
  const data = read.data;
  // Go's string(buf[:n]): invalid bytes read as U+FFFD, which is no space.
  let line = goString(data);
  if (!line.startsWith("#!")) {
    return "";
  }
  const end = line.search(/[\r\n]/);
  if (end >= 0) {
    line = line.slice(0, end);
  }
  const words = fields(line.slice(2));
  const first = words[0];
  if (first === undefined) {
    return "";
  }
  let interpreter = base(first);
  if (interpreter === "env") {
    interpreter = "";
    for (const a of words.slice(1)) {
      if (a.startsWith("-") || a.includes("=")) {
        continue;
      }
      interpreter = base(a);
      break;
    }
  }
  return interpreter;
}
