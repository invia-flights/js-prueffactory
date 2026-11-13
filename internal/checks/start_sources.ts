// The files that hold a start command besides the Dockerfile and the manifests
// of a deployment (spec checks-find-what-they-say, ticket 13, finding Q7): the
// lines of a `Procfile` and the apps of a JSON or YAML pm2 file. These readers
// turn a file into words; the parser of start_command.ts reads the words, and
// modules_entrypoints_deploy.ts decides which package a command belongs to.
//
// Hostile input (a `Procfile` of 100,000 lines, a pm2 file nested a thousand
// deep): a `Procfile` is read in one pass over its lines, a pm2 file is decoded
// by the YAML reader, which stops at its depth guard, and only the top two
// levels are looked at, so nothing recurses on the file's depth. The caller
// reads both through the guarded reader with a size cap.
import { scriptSteps } from "../discovery/testchain.ts";
import { trimSpace } from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { appendAll } from "../gocompat/append.ts";
import { isYAMLString } from "./kubernetes_documents.ts";
import { decodeYAMLDocuments } from "./structured_parse.ts";
import { maxStartSteps } from "./start_command.ts";

/** maxProcessFileBytes is the size above which a pm2 file is not read: an app list of that size is no process file. */
export const maxProcessFileBytes = 1 << 20;

/**
 * shellForm returns the words that a container runs for a shell-form command:
 * the words of one plain command, or `sh -c <text>`, which the parser opens. A
 * text without a word has none.
 */
export function shellForm(text: string): string[] {
  const steps = scriptSteps(text);
  const only = steps?.[0];
  if (steps?.length === 1 && only !== undefined) {
    return only;
  }
  return trimSpace(text) === "" ? [] : ["sh", "-c", text];
}

/** ProcfileLine is one process of a `Procfile`. */
export interface ProcfileLine {
  /** line is the line of the file the process is on, counted from 1. */
  line: number;
  /** text is the command as the file writes it. */
  text: string;
  /** argv are the words that are run for it. */
  argv: string[];
}

/** processType is what a `Procfile` line starts with: the name of the process type. */
const processType = /^[A-Za-z0-9_-]+$/;

/**
 * procfileLines returns the processes of a `Procfile`: every line of the form
 * `<type>: <command>`. A blank line, a comment and a line of another shape
 * are skipped. The file is walked once.
 */
export function procfileLines(data: Uint8Array): ProcfileLine[] {
  const out: ProcfileLine[] = [];
  let n = 0;
  for (const raw of goString(data).split("\n")) {
    n++;
    const line = trimSpace(raw);
    const colon = line.indexOf(":");
    if (colon <= 0 || line.startsWith("#")) {
      continue;
    }
    if (!processType.test(line.slice(0, colon))) {
      continue;
    }
    const text = trimSpace(line.slice(colon + 1));
    const argv = shellForm(text);
    if (argv.length > 0) {
      out.push({ line: n, text, argv });
    }
  }
  return out;
}

/**
 * pm2Processes returns what the apps of a pm2 file run, as the words of one
 * command each: the `script` of an app and its `args`. A script that is a
 * program of its own (`npm`, `node`, a shell, a wrapper) is the command; any
 * other script is a file that pm2 runs with Node. It returns null for a file
 * that is no YAML or JSON document, nests deeper than the YAML reader allows,
 * or has no app with a `script`. The file may be a mapping with `apps`, one
 * app, or a list of apps. At most maxStartSteps + 1 apps are returned: the
 * parser cuts a command after maxStartSteps steps anyway.
 */
export function pm2Processes(data: Uint8Array): string[][] | null {
  const { docs, error } = decodeYAMLDocuments(data);
  const doc = docs[0];
  if (error !== null || doc === undefined) {
    return null;
  }
  const root = doc.content[0];
  if (root === undefined) {
    return null;
  }
  let apps: yaml.Node[];
  if (root.kind === yaml.SequenceNode) {
    apps = root.content;
  } else if (root.kind === yaml.MappingNode) {
    const list = value(root, "apps");
    if (list?.kind === yaml.SequenceNode) {
      apps = list.content;
    } else if (value(root, "script") !== undefined) {
      apps = [root];
    } else {
      return null;
    }
  } else {
    return null;
  }
  const out: string[][] = [];
  for (const app of apps) {
    if (out.length > maxStartSteps) {
      break;
    }
    const words = pm2Words(app);
    if (words !== null) {
      out.push(words);
    }
  }
  return out.length === 0 ? null : out;
}

/** programs are the scripts of a pm2 app that are a program of their own: pm2 runs them as they are and not with Node. */
const programs = new Set([
  "npm",
  "npx",
  "yarn",
  "pnpm",
  "node",
  "nodejs",
  "nodemon",
  "sh",
  "bash",
  "dash",
  "ash",
  "zsh",
  "ksh",
  "tini",
  "dumb-init",
  "cross-env",
  "dotenv",
  "pm2-runtime",
]);

/** pm2Words is the command of one app: its script and args, or null for an app without a plain `script`. */
function pm2Words(app: yaml.Node): string[] | null {
  if (app.kind !== yaml.MappingNode) {
    return null;
  }
  const script = value(app, "script");
  if (script === undefined || !isYAMLString(script) || script.value === "") {
    return null;
  }
  const words: string[] = [script.value];
  const args = value(app, "args");
  if (args !== undefined) {
    if (isYAMLString(args)) {
      appendAll(words, shellForm(args.value));
    } else if (args.kind === yaml.SequenceNode) {
      for (const a of args.content) {
        if (a.kind === yaml.ScalarNode) {
          words.push(a.value);
        }
      }
    }
  }
  const name = script.value.slice(script.value.lastIndexOf("/") + 1);
  return programs.has(name) ? words : ["node", ...words];
}

/** value is the value of a key of a mapping, or undefined. */
function value(n: yaml.Node, key: string): yaml.Node | undefined {
  for (let i = 0; i + 1 < n.content.length; i += 2) {
    if (n.content[i]?.value === key) {
      return n.content[i + 1];
    }
  }
  return undefined;
}
