import { trimRight } from "../gocompat/strings.ts";

// npmPathLine matches npm's "npm error path <folder>" line (and the older
// "npm ERR! path <folder>"): the folder npm ran in or that a failed command ran
// in.
const npmPathLine = /^npm (?:error|ERR!) path(?: |$)/;

/**
 * withoutFolderLines is what npm wrote to stderr without its "path" lines. A
 * reason quotes the end of npm's stderr to say what went wrong; the path line
 * only repeats the working folder, which the Report does not name, so a reason
 * leaves it out and keeps the error code and the lines about the cause. The
 * text is the Run's own: it is redacted and cut by the caller afterwards.
 */
export function withoutFolderLines(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => !npmPathLine.test(trimRight(line, "\r")))
    .join("\n");
}
