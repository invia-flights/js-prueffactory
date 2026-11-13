// The first instruction of a Dockerfile candidate (spec 19, ticket 23). A file
// with a Dockerfile name is a target of repository.dockerfile only when its
// first instruction, after comments, parser directives and ARG lines, is
// FROM: that is what Docker itself requires, and it keeps a template or a
// note that happens to be called Dockerfile.something out of hadolint.
//
// The reader looks at the first dockerfileHeadBytes of the file and no
// further: a file of 100 MiB of comments is no Dockerfile and costs one small
// read. It works on bytes as Latin-1 text and never recurses.
import { readGuarded } from "./readcap.ts";

/** dockerfileHeadBytes is how much of a Dockerfile candidate the first-instruction rule reads. */
export const dockerfileHeadBytes = 64 << 10;

/**
 * startsWithFrom says whether the file at rel under root has FROM as its first
 * instruction. A file that cannot be read, a file that holds a NUL byte (a
 * binary file) and a file without any instruction in its first
 * dockerfileHeadBytes say no.
 */
export function startsWithFrom(root: string, rel: string): boolean {
  const read = readGuarded(root, rel, {
    limit: dockerfileHeadBytes,
    over: "truncate",
  });
  return read.kind === "ok" && firstInstructionIsFrom(read.data);
}

/** escapeDirective is the parser directive that changes the line continuation character. */
const escapeDirective = /^#[ \t]*escape[ \t]*=[ \t]*([\\`])[ \t]*$/i;

/** directive is any parser directive: `# name=value`. */
const directive = /^#[ \t]*[a-z]+[ \t]*=/i;

/** firstInstructionIsFrom is the rule of startsWithFrom on the bytes read. */
export function firstInstructionIsFrom(data: Uint8Array): boolean {
  if (data.includes(0)) {
    return false;
  }
  let text = Buffer.from(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  ).toString("latin1");
  // The UTF-8 byte order mark, read as Latin-1.
  if (text.startsWith("\xEF\xBB\xBF")) {
    text = text.slice(3);
  }
  let escape = "\\";
  let directives = true;
  let continued = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") {
      directives = false;
      continue;
    }
    if (line.startsWith("#")) {
      // A parser directive counts only in the block of comment lines that
      // starts the file, before the first blank line, comment or instruction.
      if (directives && !continued) {
        const e = escapeDirective.exec(line);
        if (e?.[1] !== undefined) {
          escape = e[1];
        } else if (!directive.test(line)) {
          directives = false;
        }
      }
      continue;
    }
    directives = false;
    if (continued) {
      continued = line.endsWith(escape);
      continue;
    }
    const word = line.split(/[ \t]/, 1)[0] ?? "";
    switch (word.toUpperCase()) {
      case "ARG":
        continued = line.endsWith(escape);
        break;
      case "FROM":
        return true;
      default:
        return false;
    }
  }
  return false;
}
