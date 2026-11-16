import { readdirSync } from "node:fs";

import { errNotRegular, errTooLarge, readCapped } from "../checks/readcap.ts";
import { formatFloatV } from "../gocompat/fmt.ts";
import { clean as cleanPath } from "../gocompat/path.ts";
import { GoError, readFailure } from "../gocompat/os.ts";
import { serviceEnvironmentInvalid } from "../resultset/reason_codes.ts";
import {
  compareBytes,
  sortStrings,
  trim,
  trimSpace,
} from "../gocompat/strings.ts";
import { type ServiceFamily, serviceFamilyOf } from "../toolset/services.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { interpolate, readDotEnv } from "./compose_env.ts";
import { cut } from "./nodetestargs.ts";
import { splitSteps } from "./testchain.ts";
import { shownEnvName, shownPath } from "../checks/shown_text.ts";

// ComposeService is one service of the project's compose files: either a
// test Service the Run starts for its test suites, or one it never starts.
/**
 * NotStarted says why the Run never starts a compose service. Its code is a
 * vocabulary of its own (not a reason code of an execution).
 */
export interface NotStarted {
  readonly code: string;
  readonly reason: string;
}

export interface ComposeService {
  // name is the compose service name. It is the host name tests reach the
  // Service under.
  name: string;
  // file is the compose file whose entry names the image the Run uses,
  // relative to the project root. It is "" for a service without an image.
  file: string;
  // declared is the image as the compose file names it, interpolated as far
  // as the project's .env file allows.
  declared: string;
  // family is the test Service family, such as "valkey", or "" for a
  // service that is not a test Service.
  family: string;
  // notStarted says why the Run never starts the service. It is null for a
  // test Service the Run starts, also when its variables are unresolved.
  notStarted: NotStarted | null;
  // env holds the service's `environment` entries, interpolated from the
  // project's .env file. Only test Services have it (null otherwise, as
  // Go's nil map).
  env: Map<string, string> | null;
  // unresolved names the variables of env that neither the .env file nor a
  // default can answer, sorted. The service is blocked while there are any.
  unresolved: string[];
  // versionDiffers is true when the compose file asks for another version
  // than the pinned one.
  versionDiffers: boolean;
  // definedIn is the first compose file that defines the service, relative to
  // the project root: the base file or its override file for a service the
  // base pair names, else the first other file that adds it. Unlike file it
  // is set for a service without an image.
  definedIn: string;
  // decidedBy is the file whose definition the Run uses for the service: the
  // file that names its image, else definedIn.
  decidedBy: string;
  // alsoDefinedIn lists the other compose files of the project root that
  // name the service, sorted: the other file of the base pair, files that
  // only add Services and name it anyway, base file names that lost to the
  // base file. Only the base pair decides anything about the service.
  alsoDefinedIn: string[];
  // build is true when the service has a `build` section.
  build: boolean;
  // buildContext is the folder the `build` section builds, relative to the
  // project root and cleaned ("." for the root), or null when the service has
  // no `build` section or its context is no folder of the project (a URL, an
  // absolute path, a path that leaves the project, a variable).
  buildContext: string | null;
  // commandFile and entrypointFile are the compose files whose definition
  // gave `command` and `entrypoint` ("" when there is none): the last file of
  // the base pair that sets it.
  commandFile: string;
  entrypointFile: string;
  // command and entrypoint are the service's `command` and `entrypoint`, or
  // null when the compose files name none. A later file replaces them.
  command: ComposeCommand | null;
  entrypoint: ComposeCommand | null;
  // dependsOn names the services this one waits for (`depends_on`, in list
  // or map form, merged over the files), sorted.
  dependsOn: string[];
  // waitsForCompletion names the services this one waits for until they have
  // ended with exit code 0 (`depends_on` with the condition
  // `service_completed_successfully`, map form only), sorted. They are among
  // dependsOn.
  waitsForCompletion: string[];
}

// ComposeCommand is a `command` or `entrypoint` of a compose service. text is
// how it reads: the words of the list form joined by a space, or the string
// form as written. words are the arguments the container is started with,
// or null when the string form needs a shell (an operator, a substitution)
// or a list item is no scalar, so that nothing is known about the arguments.
export interface ComposeCommand {
  text: string;
  words: string[] | null;
}

// startable says whether the Run starts the service, unresolved variables
// aside.
export function startable(s: ComposeService): boolean {
  return s.family !== "" && s.notStarted === null;
}

// ComposeProblem is a compose file that could not be read. reason names no
// path of the host: a read error is a short cause such as "permission denied",
// and a YAML error is the parser's first line (project text, which a Report
// quotes). messages are the first maxProblemMessages errors of a file that
// does not fit the compose format, each with its line, as written for a
// reader (the Go type of a mismatch is named as what it stands for); more
// counts the errors after them. Both are empty for a file that is no YAML or
// that could not be read: reason says why.
export interface ComposeProblem {
  path: string;
  reason: string;
  messages: string[];
  more: number;
}

// maxProblemMessages is how many messages of a file that does not fit the
// compose format a problem keeps.
export const maxProblemMessages = 3;

// ComposeKey is a compose key the Run reads no further than the file that
// names it: `include` of a file, and `extends`, `env_file` and `profiles` of
// a service.
export type ComposeKey = "include" | "extends" | "env_file" | "profiles";

// ComposeKeysNotFollowed names the keys of one service, or of one file for a
// top-level `include` (service is null), that the Run does not follow. The
// keys are in the order include, extends, env_file, profiles. path is the
// first file that uses one of them.
export interface ComposeKeysNotFollowed {
  path: string;
  service: string | null;
  keys: ComposeKey[];
}

const maxComposeBytes = 1 << 20;

// composeFile matches every file name that starts like a compose file. It is
// the loose reading that only the redaction of secrets uses; Discovery reads
// the files that composeFileSet names, and so does repository.compose.
const composeFile = /^(docker-compose|compose)[^/]*\.ya?ml$/;

// isComposeFile says whether a project root file name starts like a compose
// file, for the redaction of secrets only.
export function isComposeFile(name: string): boolean {
  return composeFile.test(name);
}

// baseCandidates are the file names `docker compose` looks for when it gets no
// file flag, in the order of the spec: the first that exists is the base file.
const baseCandidates = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
];

// additiveFile matches compose.<name>.<ext> and docker-compose.<name>.<ext>.
// A name that only starts with "compose" (composer.yaml, compose-notes.yml)
// does not match.
const additiveFile = /^(?:docker-compose|compose)\.[^/]+\.ya?ml$/;

/**
 * ComposeFileSet are the compose files of the project root, by the role they
 * play. base and override are the base pair `docker compose` loads when it
 * gets no file flag; additive files only add the services the base pair does
 * not define; ignored files are base file names that lost to the base file.
 */
export interface ComposeFileSet {
  base: string | null;
  override: string | null;
  additive: string[];
  ignored: string[];
}

/**
 * composeFileSet sorts the file names of the project root into the roles of a
 * compose file. The base file is the first that exists of compose.yaml,
 * compose.yml, docker-compose.yaml and docker-compose.yml. Its override file
 * has the same name with ".override" before the extension; as `docker compose`
 * does, one with the other extension counts when there is none with the
 * extension of the base file. Every other file named compose.<name>.<ext> or
 * docker-compose.<name>.<ext> is additive. Names are exact, in lower case.
 */
export function composeFileSet(names: readonly string[]): ComposeFileSet {
  const present = new Set(names);
  const base = baseCandidates.find((n) => present.has(n)) ?? null;
  let override: string | null = null;
  if (base !== null) {
    const stem = base.slice(0, base.lastIndexOf("."));
    const ext = base.slice(base.lastIndexOf(".") + 1);
    const other = ext === "yaml" ? "yml" : "yaml";
    for (const e of [ext, other]) {
      const candidate = `${stem}.override.${e}`;
      if (present.has(candidate)) {
        override = candidate;
        break;
      }
    }
  }
  const additive = sortStrings(
    names.filter((n) => additiveFile.test(n) && n !== override),
  );
  const ignored = sortStrings(
    names.filter((n) => baseCandidates.includes(n) && n !== base),
  );
  return { base, override, additive, ignored };
}

// ComposeNotUsed is a compose-named file of the project root that contributed
// nothing to the services: the Report names it in the Limitation
// compose_files_not_used.
export interface ComposeNotUsed {
  path: string;
  message: string;
}

// notUsedMessage is the text of the Limitation for a file that contributed
// nothing. The words are fixed; the file name goes through the shown-text
// helper.
function notUsedMessage(
  file: string,
  role: "override" | "additive" | "ignored",
  base: string | null,
): string {
  const named = `The compose file ${shownPath(file)}`;
  if (role === "ignored") {
    return `${named} is not used: the Run reads ${shownPath(base ?? "")} as the base file, and a second base file is not read for Services.`;
  }
  if (role === "override") {
    return `${named} is not used: as the override file of the base file it names no service.`;
  }
  return `${named} is not used: another compose file only adds the Services that the base file and its override file do not define, and this file adds none.`;
}

const serviceName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

const serviceType =
  'struct { Image string "yaml:\\"image\\""; Build interface {} "yaml:\\"build\\""; Environment interface {} "yaml:\\"environment\\""; Command interface {} "yaml:\\"command\\""; Entrypoint interface {} "yaml:\\"entrypoint\\""; DependsOn interface {} "yaml:\\"depends_on\\""; Extends interface {} "yaml:\\"extends\\""; EnvFile interface {} "yaml:\\"env_file\\""; Profiles interface {} "yaml:\\"profiles\\"" }';

// composeSchema is the Go type the compose files are decoded into.
const composeSchema: yaml.Schema = {
  kind: "struct",
  type: `struct { Services map[string]*${serviceType} "yaml:\\"services\\""; Include interface {} "yaml:\\"include\\"" }`,
  fields: [
    { name: "include", schema: { kind: "any" } },
    {
      name: "services",
      schema: {
        kind: "map",
        type: `map[string]*${serviceType}`,
        key: { kind: "string" },
        elem: {
          kind: "pointer",
          type: `*${serviceType}`,
          elem: {
            kind: "struct",
            type: serviceType,
            fields: [
              { name: "image", schema: { kind: "string" } },
              { name: "build", schema: { kind: "any" } },
              { name: "environment", schema: { kind: "any" } },
              { name: "command", schema: { kind: "any" } },
              { name: "entrypoint", schema: { kind: "any" } },
              { name: "depends_on", schema: { kind: "any" } },
              { name: "extends", schema: { kind: "any" } },
              { name: "env_file", schema: { kind: "any" } },
              { name: "profiles", schema: { kind: "any" } },
            ],
          },
        },
      },
    },
  ],
};

interface ComposeDoc {
  services: Map<string, RawDef | null> | null;
  include: unknown;
}

interface RawDef {
  image: string;
  build: unknown;
  environment: unknown;
  command: unknown;
  entrypoint: unknown;
  depends_on: unknown;
  extends: unknown;
  env_file: unknown;
  profiles: unknown;
}

// readCompose reads the compose files in the project root the way
// `docker compose` loads them without a file flag: the base file (the first
// that exists of compose.yaml, compose.yml, docker-compose.yaml and
// docker-compose.yml) with its override file layered over it. The other files
// named compose.<name>.<ext> or docker-compose.<name>.<ext> only add the
// services the base pair does not define; a base file name that lost to the
// base file is read for the files that also define a service, and decides
// nothing. It returns the services sorted by name and the compose-named files
// that contributed nothing. Files in subfolders are not read, and neither is
// anything outside root.
export function readCompose(
  root: string,
): [
  ComposeService[],
  ComposeProblem[],
  ServiceEnvironment[],
  ComposeNotUsed[],
  ComposeKeysNotFollowed[],
] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [[], [], [], [], []];
  }
  const rootFiles = entries.filter((e) => e.isFile()).map((e) => e.name);
  const set = composeFileSet(rootFiles);
  const dotenv = readDotEnv(root, ".env");

  // "redaction" is the role of a file that only starts like a compose file
  // (composer.yaml, compose-notes.yml): it is no compose file, but its
  // `environment` sections were always registered for Redaction, so they
  // still are. It adds nothing else, and says nothing when it cannot be read.
  type Role = "base" | "override" | "additive" | "ignored" | "redaction";
  const ordered: [string, Role][] = [];
  if (set.base !== null) ordered.push([set.base, "base"]);
  if (set.override !== null) ordered.push([set.override, "override"]);
  for (const name of set.additive) ordered.push([name, "additive"]);
  for (const name of set.ignored) ordered.push([name, "ignored"]);
  const inSet = new Set(ordered.map(([name]) => name));
  for (const name of sortStrings(rootFiles.filter(isComposeFile))) {
    if (!inSet.has(name)) ordered.push([name, "redaction"]);
  }

  const problems: ComposeProblem[] = [];
  const merged = new Map<string, RawService>();
  // secrets holds the `environment` of every definition in every file, one
  // entry per service and file, never layered over another: a file that
  // decides nothing, or a value that a later file replaces, is still a value
  // Redaction must know.
  const secrets: [string, Map<string, EnvValue>][] = [];
  // namedIn lists, per service, the files that name it.
  const namedIn = new Map<string, string[]>();
  const readable = new Set<string>();
  const contributed = new Set<string>();
  // includes lists the files with a top-level `include`; the ones that
  // contributed nothing are dropped at the end.
  const includes: string[] = [];
  for (const [name, role] of ordered) {
    let data: Uint8Array;
    try {
      data = readComposeFile(root, name);
    } catch (e) {
      if (role !== "redaction") {
        problems.push({
          path: name,
          reason: readFailure(e),
          messages: [],
          more: 0,
        });
      }
      continue;
    }
    let doc: ComposeDoc;
    try {
      doc = yaml.unmarshal(data, composeSchema) as ComposeDoc;
    } catch (e) {
      if (e instanceof yaml.YAMLError || e instanceof yaml.YAMLTypeError) {
        if (role !== "redaction") problems.push(composeProblem(name, e));
        continue;
      }
      throw e;
    }
    readable.add(name);
    if (role !== "redaction" && keyUsed(doc.include)) includes.push(name);
    if (role === "base") contributed.add(name);
    for (const [svc, def] of doc.services ?? []) {
      if (def !== null) {
        const env = new Map<string, EnvValue>();
        mergeEnvironment(env, def.environment);
        secrets.push([svc, env]);
      }
      if (role === "redaction") continue;
      const files = namedIn.get(svc);
      if (files === undefined) namedIn.set(svc, [name]);
      else files.push(name);
      let m = merged.get(svc);
      if (role === "additive" || role === "ignored") {
        // Only the base pair decides. A file that only adds Services adds a
        // service nobody defined before, and changes none.
        if (m !== undefined || role === "ignored") continue;
        contributed.add(name);
      } else if (role === "override") {
        contributed.add(name);
      }
      if (!m) {
        m = {
          image: "",
          file: "",
          definedIn: name,
          keys: new Map(),
          build: false,
          buildContext: null,
          command: null,
          commandFile: "",
          entrypoint: null,
          entrypointFile: "",
          dependsOn: new Set(),
          waitsForCompletion: new Set(),
          env: new Map(),
        };
        merged.set(svc, m);
      }
      if (def === null) continue;
      for (const [key, section] of [
        ["extends", def.extends],
        ["env_file", def.env_file],
        ["profiles", def.profiles],
      ] as const) {
        if (keyUsed(section) && !m.keys.has(key)) m.keys.set(key, name);
      }
      if (def.image !== "") {
        m.image = def.image;
        m.file = name;
      }
      if (def.build !== null) {
        m.build = true;
        m.buildContext = buildContextOf(def.build);
      }
      const command = composeCommand(def.command);
      if (command !== null) {
        m.command = command;
        m.commandFile = name;
      }
      const entrypoint = composeCommand(def.entrypoint);
      if (entrypoint !== null) {
        m.entrypoint = entrypoint;
        m.entrypointFile = name;
      }
      for (const d of dependencyNames(def.depends_on)) m.dependsOn.add(d);
      for (const d of completionDependencies(def.depends_on)) {
        m.waitsForCompletion.add(d);
      }
      mergeEnvironment(m.env, def.environment);
    }
  }

  const out = [...merged].map(([name, m]) =>
    resolveService(m, name, dotenv, namedIn.get(name) ?? []),
  );
  out.sort((a, b) => compareBytes(a.name, b.name));
  const environments = secrets
    .map(([service, env]): ServiceEnvironment => ({
      service,
      env: serviceEnvironment(env, dotenv)[0],
    }))
    .sort((a, b) => compareBytes(a.service, b.service));
  const notUsed: ComposeNotUsed[] = [];
  for (const [name, role] of ordered) {
    if (
      role === "base" ||
      role === "redaction" ||
      !readable.has(name) ||
      contributed.has(name)
    ) {
      continue;
    }
    notUsed.push({ path: name, message: notUsedMessage(name, role, set.base) });
  }
  notUsed.sort((a, b) => compareBytes(a.path, b.path));
  const notFollowed: ComposeKeysNotFollowed[] = [];
  for (const file of includes) {
    if (contributed.has(file)) {
      notFollowed.push({ path: file, service: null, keys: ["include"] });
    }
  }
  for (const [service, m] of merged) {
    if (m.keys.size === 0) continue;
    const keys = (["extends", "env_file", "profiles"] as const).filter((k) =>
      m.keys.has(k),
    );
    // The first file in the order the Run reads them (base file, override
    // file, additive files), not the smallest name.
    const place = (file: string): number =>
      ordered.findIndex(([name]) => name === file);
    let path = m.definedIn;
    let first = Infinity;
    for (const k of keys) {
      const file = m.keys.get(k) ?? m.definedIn;
      const at = place(file);
      if (at !== -1 && at < first) {
        first = at;
        path = file;
      }
    }
    notFollowed.push({ path, service, keys });
  }
  notFollowed.sort(
    (a, b) =>
      compareBytes(a.service ?? "", b.service ?? "") ||
      compareBytes(a.path, b.path),
  );
  return [out, problems, environments, notUsed, notFollowed];
}

// ServiceEnvironment is the interpolated `environment` of one compose
// service, whether or not the Run starts it: Redaction reads it for the
// values that look like secrets.
export interface ServiceEnvironment {
  service: string;
  env: Map<string, string>;
}

function firstLine(s: string): string {
  return cut(s, "\n")[0];
}

// keyUsed says whether a compose key has a value that asks for something: a
// key with no value, an empty list, an empty mapping and an empty string ask
// for nothing.
function keyUsed(section: unknown): boolean {
  if (section === null || section === undefined) return false;
  if (typeof section === "string") return trimSpace(section) !== "";
  if (Array.isArray(section)) return section.length > 0;
  if (section instanceof Map) return section.size > 0;
  return true;
}

// composeProblem is the problem of a compose file that is no valid YAML of the
// compose format. A mismatch with the format (a list where services is a
// mapping, a duplicate key) lists its first errors, each with its line.
function composeProblem(
  path: string,
  e: yaml.YAMLError | yaml.YAMLTypeError,
): ComposeProblem {
  const lead = "it is not valid YAML of the compose format: ";
  if (e instanceof yaml.YAMLTypeError && e.errors.length > 0) {
    const messages = e.errors.slice(0, maxProblemMessages).map(plainTypeName);
    return {
      path,
      reason: lead + messages.join("; "),
      messages,
      more: e.errors.length - messages.length,
    };
  }
  return { path, reason: lead + firstLine(e.message), messages: [], more: 0 };
}

// plainTypeName names what the Go type at the end of a mismatch message
// stands for: "line 2: cannot unmarshal !!seq into map[string]*struct {...}"
// reads "... into the mapping of services". The part before it is the
// parser's own.
function plainTypeName(message: string): string {
  return message
    .replace(
      / into map\[string\]\*struct \{.*$/s,
      " into the mapping of services",
    )
    .replace(/ into struct \{ Services .*$/s, " into a compose file")
    .replace(/ into struct \{.*$/s, " into a service");
}

// readComposeFile reads a regular file of at most maxComposeBytes below root
// through the guarded reader (rel is the path below root). A link that leaves
// root is refused, so that nothing outside the project is read. Its errors
// carry Go's texts.
export function readComposeFile(root: string, rel: string): Uint8Array {
  try {
    return readCapped(root, rel, maxComposeBytes);
  } catch (e) {
    if (e === errNotRegular) {
      throw new GoError(
        "it is not a regular file",
        false,
        "it is not a regular file",
      );
    }
    if (e === errTooLarge) {
      const why = `it is larger than ${String(maxComposeBytes)} bytes`;
      throw new GoError(why, false, why);
    }
    throw e;
  }
}

// EnvValue is one `environment` entry before interpolation. fromEnvFile
// marks an entry without a value, which compose takes from the environment.
interface EnvValue {
  raw: string;
  fromEnvFile: boolean;
}

interface RawService {
  image: string;
  file: string;
  definedIn: string;
  // keys maps each key of `extends`, `env_file` and `profiles` that a
  // definition used to the first file that used it.
  keys: Map<"extends" | "env_file" | "profiles", string>;
  build: boolean;
  buildContext: string | null;
  command: ComposeCommand | null;
  commandFile: string;
  entrypoint: ComposeCommand | null;
  entrypointFile: string;
  dependsOn: Set<string>;
  waitsForCompletion: Set<string>;
  env: Map<string, EnvValue>;
}

// buildContextOf is the folder a `build` section builds: the string form or
// the `context` of the map form (the current folder when it has none), cleaned.
// It is null for a context that is no folder below the project root: a URL, an
// absolute path, a path that leaves the project, a text with a variable.
function buildContextOf(section: unknown): string | null {
  let context: unknown = section;
  if (section instanceof Map && !(section instanceof yaml.AnyMap)) {
    context = (section as Map<string, unknown>).get("context") ?? ".";
  }
  if (typeof context !== "string" || context === "") return null;
  if (context.includes("$") || context.includes("://")) return null;
  if (context.startsWith("/") || context.startsWith("git@")) return null;
  const cleaned = cleanPath(context);
  if (cleaned === ".." || cleaned.startsWith("../")) return null;
  return cleaned;
}

// composeCommand reads a `command` or `entrypoint` section. It is null when
// there is none, or when the section is neither a string nor a list.
function composeCommand(section: unknown): ComposeCommand | null {
  if (typeof section === "string") {
    const text = trimSpace(section);
    if (text === "") return null;
    const { steps, problem } = splitSteps(text);
    const words = problem === "" && steps.length === 1 ? steps[0]?.words : null;
    return { text, words: words ?? null };
  }
  if (!Array.isArray(section) || section.length === 0) return null;
  const words: string[] = [];
  for (const item of section) {
    if (typeof item === "string") {
      words.push(item);
    } else if (typeof item === "number" || typeof item === "boolean") {
      words.push(scalarText(item));
    } else {
      return { text: "", words: null };
    }
  }
  return { text: words.join(" "), words };
}

// dependencyNames lists the services a `depends_on` section names: the
// strings of the list form or the keys of the map form, whose values hold
// the condition.
function dependencyNames(section: unknown): string[] {
  if (Array.isArray(section)) {
    return section.filter((x): x is string => typeof x === "string");
  }
  if (section instanceof Map && !(section instanceof yaml.AnyMap)) {
    return [...(section as Map<string, unknown>).keys()];
  }
  return [];
}

const completed = "service_completed_successfully";

// completionDependencies lists the services a `depends_on` section waits for
// with the condition `service_completed_successfully`. Only the map form has
// conditions.
function completionDependencies(section: unknown): string[] {
  if (!(section instanceof Map) || section instanceof yaml.AnyMap) return [];
  const out: string[] = [];
  for (const [name, value] of section as Map<string, unknown>) {
    if (!(value instanceof Map) || value instanceof yaml.AnyMap) continue;
    if ((value as Map<string, unknown>).get("condition") === completed) {
      out.push(name);
    }
  }
  return out;
}

// mergeEnvironment adds the entries of an `environment` section, in map or
// list form, over the ones already there. Only a map[string]interface{}
// counts as the map form: a mapping with a key that is not a string decodes
// to a map[interface{}]interface{} and is ignored, as in Go.
function mergeEnvironment(into: Map<string, EnvValue>, section: unknown): void {
  if (section instanceof Map && !(section instanceof yaml.AnyMap)) {
    for (const [k, v] of section as Map<string, unknown>) {
      if (v === null) {
        into.set(k, { raw: "", fromEnvFile: true });
        continue;
      }
      into.set(k, { raw: scalarText(v), fromEnvFile: false });
    }
  } else if (Array.isArray(section)) {
    for (const item of section) {
      if (typeof item !== "string") continue;
      const [k, v, found] = cut(item, "=");
      if (found) into.set(k, { raw: v, fromEnvFile: false });
      else into.set(item, { raw: "", fromEnvFile: true });
    }
  }
}

// scalarText is how a decoded value reads as an environment value: bools and
// floats as strconv formats them (floats never in exponent form), the rest
// as fmt.Sprint prints it.
function scalarText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return formatFloatNoExponent(v);
  return yaml.sprint(v);
}

// formatFloatNoExponent is strconv.FormatFloat(x, 'f', -1, 64): the shortest
// digits that round-trip, never in exponent form.
function formatFloatNoExponent(x: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (x === Infinity) return "+Inf";
  if (x === -Infinity) return "-Inf";
  if (Object.is(x, -0)) return "-0";
  const s = formatFloatV(x);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign = "", lead = "", frac = "", expText = "0"] = m;
  const digits = lead + frac;
  const point = 1 + Number(expText);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) {
    return sign + digits + "0".repeat(point - digits.length);
  }
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

// resolveService turns the merged entry into a ComposeService.
function resolveService(
  m: RawService,
  name: string,
  dotenv: ReadonlyMap<string, string>,
  namedIn: readonly string[],
): ComposeService {
  const decidedBy = m.file !== "" ? m.file : m.definedIn;
  const s: ComposeService = {
    name,
    file: m.file,
    declared: "",
    family: "",
    notStarted: null,
    env: null,
    unresolved: [],
    versionDiffers: false,
    definedIn: m.definedIn,
    decidedBy,
    alsoDefinedIn: sortStrings(namedIn.filter((f) => f !== decidedBy)),
    build: m.build,
    buildContext: m.buildContext,
    commandFile: m.commandFile,
    entrypointFile: m.entrypointFile,
    command: m.command,
    entrypoint: m.entrypoint,
    dependsOn: sortStrings([...m.dependsOn]),
    waitsForCompletion: sortStrings([...m.waitsForCompletion]),
  };
  const notStarted = (code: string, reason: string): ComposeService => {
    s.notStarted = { code, reason };
    return s;
  };

  const [image, imageUnresolved] = interpolate(m.image, dotenv);
  s.declared = imageUnresolved.length > 0 ? m.image : image;
  if (!serviceName.test(name)) {
    return notStarted(
      "invalid_service_name",
      "the service name is not usable as a host name",
    );
  }
  if (m.build) {
    return notStarted(
      "build_section",
      "the service has a build section, so it is the project's own code and not a test Service",
    );
  }
  if (m.image === "")
    return notStarted("no_image", "the service names no image");
  if (imageUnresolved.length > 0) {
    return notStarted(
      "unknown_image",
      "the image name uses variables the .env file does not answer: " +
        imageUnresolved.join(", "),
    );
  }

  const ref = parseImage(image);
  if (ref.registry !== "") {
    return notStarted(
      "private_registry",
      `the image comes from the registry ${ref.registry}, and only official Docker Hub images are started`,
    );
  }
  const family = serviceFamilyOf(ref.repo);
  if (!family) {
    return notStarted(
      "unknown_image",
      `the image ${ref.repo} belongs to no known test Service family`,
    );
  }
  s.family = family.name;
  s.versionDiffers = versionDiffers(ref, family);

  const [env, unresolved] = serviceEnvironment(m.env, dotenv);
  const broken = nulVariables(m, env);
  if (broken.length > 0) {
    return notStarted(
      serviceEnvironmentInvalid,
      "the environment is not usable: " +
        broken.join(", ") +
        (broken.length === 1 ? " has" : " have") +
        " a NUL byte in its name or value, which a container cannot take",
    );
  }
  [s.env, s.unresolved] = [env, unresolved];
  return s;
}

export { serviceEnvironmentInvalid };

// maxNamedVariables is how many broken variables the reason names.
const maxNamedVariables = 5;

// nulVariables names the variables of a merged service whose name or value,
// interpolated, holds a NUL byte, sorted, at most maxNamedVariables and then
// the number of the rest. Only names pass the shown-text helper: a value is
// never part of the text. A name with a NUL byte shows as the helper's
// placeholder.
function nulVariables(
  m: RawService,
  env: ReadonlyMap<string, string>,
): string[] {
  const names = new Set<string>();
  for (const k of m.env.keys()) {
    if (k.includes("\0")) names.add(shownEnvName(k));
  }
  for (const [k, v] of env) {
    if (v.includes("\0")) names.add(shownEnvName(k));
  }
  const all = sortStrings([...names]);
  if (all.length <= maxNamedVariables) return all;
  return [
    ...all.slice(0, maxNamedVariables),
    `${String(all.length - maxNamedVariables)} more`,
  ];
}

// serviceEnvironment is the `environment` of a merged service with its
// variables interpolated from the .env file, and the names that nothing
// answers, sorted.
function serviceEnvironment(
  raw: ReadonlyMap<string, EnvValue>,
  dotenv: ReadonlyMap<string, string>,
): [Map<string, string>, string[]] {
  const env = new Map<string, string>();
  const unresolved = new Set<string>();
  for (const [k, v] of raw) {
    if (!envName.test(k)) continue;
    if (v.fromEnvFile) {
      const val = dotenv.get(k);
      if (val !== undefined) env.set(k, val);
      continue;
    }
    const [val, missing] = interpolate(v.raw, dotenv);
    for (const n of missing) unresolved.add(n);
    env.set(k, val);
  }
  return [env, sortStrings([...unresolved])];
}

// ImageRef is a parsed image reference: registry is the host of a registry
// other than Docker Hub, or ""; repo the repository on Docker Hub without
// "library/".
interface ImageRef {
  registry: string;
  repo: string;
  tag: string;
  digest: string;
}

const dockerHubHosts = new Set([
  "docker.io",
  "index.docker.io",
  "registry-1.docker.io",
]);

function parseImage(image: string): ImageRef {
  const ref: ImageRef = { registry: "", repo: "", tag: "", digest: "" };
  let rest = image;
  const at = rest.indexOf("@");
  if (at >= 0) {
    ref.digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    ref.tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const [first, remainder, ok] = cut(rest, "/");
  if (ok && (/[.:]/.test(first) || first === "localhost")) {
    if (dockerHubHosts.has(first)) {
      rest = remainder;
    } else {
      ref.registry = first;
      ref.repo = remainder;
      return ref;
    }
  }
  ref.repo = rest.startsWith("library/") ? rest.slice(8) : rest;
  return ref;
}

// versionDiffers says whether the compose file asks for another version
// series than the family's pinned image. A missing tag, `latest` and tags
// that are no version, such as `alpine`, ask for no particular version.
function versionDiffers(ref: ImageRef, family: ServiceFamily): boolean {
  if (ref.digest !== "" && ref.digest !== family.image.digest) return true;
  const want = versionParts(ref.tag);
  const have = versionParts(family.version);
  for (let i = 0; i < want.length && i < have.length; i++) {
    if (want[i] !== have[i]) return true;
  }
  return false;
}

// versionParts reads the leading numbers of a tag: "8.1-alpine" is [8 1].
function versionParts(tag: string): bigint[] {
  const head = /^[0-9.]*/.exec(tag)?.[0] ?? "";
  const parts: bigint[] = [];
  for (const p of trim(head, ".").split(".")) {
    // strconv.Atoi: decimal digits within the int64 range.
    if (!/^[0-9]+$/.test(p)) break;
    const n = BigInt(p);
    if (n > 2n ** 63n - 1n) break;
    parts.push(n);
  }
  return parts;
}
