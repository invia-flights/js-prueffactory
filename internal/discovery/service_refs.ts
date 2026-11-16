import { readGuarded } from "../checks/readcap.ts";
import { base } from "../gocompat/path.ts";
import { sortStrings, trimSpace } from "../gocompat/strings.ts";
import { TestCode } from "./classify.ts";
import { dotEnvValue } from "./compose_env.ts";
import type { File, Package, Project } from "./discovery.ts";
import { cut } from "./nodetestargs.ts";
import type { Steps } from "./steps.ts";
import { quoteMeta } from "../gocompat/quotemeta.ts";

// ServiceRef says that a package's test environment refers to a compose
// Service the Run does not start, so that tests which need it will fail for
// reasons outside the project.
export interface ServiceRef {
  // service is the compose service name.
  service: string;
  // file is the project path of the first file that refers to it, and line
  // the 1-based line.
  file: string;
  line: number;
}

// InitServiceRef says that a package's Suites may use a Service that an Init
// service prepares, so that they fail for a reason of the Run's environment
// while the Run does not start the Init service.
export interface InitServiceRef {
  // initService is the name of the Init service.
  initService: string;
  // services are the Services it prepares that the package refers to, or all
  // of them when no package refers to any.
  services: string[];
  // file and line are where the package first refers to one of them (see
  // ServiceRef). Both are empty when no package of the project refers to the
  // Services the Init service prepares: then every Suite of every package may
  // use them, since every Suite gets every Service the Run starts.
  file: string;
  line: number;
}

// maxServiceRefFileBytes is the largest file the search reads.
const maxServiceRefFileBytes = 512 << 10;

// readServiceRefs marks every package whose env files or Test code refer to
// a compose Service that is not started: a URL host (`://name:`, `://name/`
// or the name at the end of the URL) or, in an env file, a value that names a
// host (see lineRefersTo). It reads files as text only. It is a heuristic: a
// name found in a comment or an unrelated string counts too, and a reference
// built in code is missed.
//
// Env files are `.env*` and `*.env` at any depth of the package outside
// node_modules, Test code folders included. Test code is searched for URL
// hosts only. The Services considered are the ones the Run does not start for
// a reason of the compose file; the project's own startable Services never
// are.
export function* readServiceRefs(root: string, proj: Project): Steps<void> {
  const names = proj.services
    .filter(
      (s) =>
        s.notStarted !== null && s.notStarted.code !== "invalid_service_name",
    )
    .map((s) => s.name);
  if (names.length === 0) return;
  sortStrings(names);
  for (const pkg of proj.packages) {
    pkg.serviceRefs = serviceRefsOf(root, pkg, names);
    yield;
  }
}

// readInitServiceRefs marks the packages whose Suites may use a Service that
// an Init service prepares: the packages whose env files or Test code refer to
// the prepared Service, found with the search of readServiceRefs, or, when no
// package does, every package. It needs Project.initServices.
export function* readInitServiceRefs(root: string, proj: Project): Steps<void> {
  if (proj.initServices.length === 0) return;
  // One search per package over the Services of all Init services; the
  // references of one Init service are the ones to its own Services, in the
  // order the search found them.
  const names = sortStrings([
    ...new Set(proj.initServices.flatMap((i) => i.prepares)),
  ]);
  const refs: ServiceRef[][] = [];
  for (const pkg of proj.packages) {
    refs.push(serviceRefsOf(root, pkg, names));
    yield;
  }
  for (const init of proj.initServices) {
    const prepares = sortStrings([...init.prepares]);
    const found = refs.map((r) =>
      r.filter((x) => prepares.includes(x.service)),
    );
    const named = found.some((r) => r.length > 0);
    proj.packages.forEach((pkg, i) => {
      const own = found[i] ?? [];
      if (named && own.length === 0) return;
      const [first] = own;
      pkg.initServiceRefs.push({
        initService: init.name,
        services: named ? sortStrings(own.map((r) => r.service)) : prepares,
        file: first?.file ?? "",
        line: first?.line ?? 0,
      });
    });
  }
}

function serviceRefsOf(
  root: string,
  pkg: Package,
  names: readonly string[],
): ServiceRef[] {
  // Env files first, then Test code, each in path order, so that the file
  // named for a Service is the most telling one.
  const envFiles: File[] = [];
  const testFiles: File[] = [];
  for (const f of pkg.files) {
    if (isEnvFile(f.path)) envFiles.push(f);
    else if (f.class === TestCode) testFiles.push(f);
  }
  const out: ServiceRef[] = [];
  const found = new Set<string>();
  const patterns = new Map(names.map((n) => [n, urlHost(n)]));
  const scan = (files: readonly File[], env: boolean) => {
    for (const f of files) {
      if (found.size === names.length) return;
      const data = readSearchable(root, f.path);
      if (data === null) continue;
      const lines = data.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        for (const name of names) {
          if (
            !found.has(name) &&
            lineRefersTo(line, name, patterns.get(name) ?? urlHost(name), env)
          ) {
            found.add(name);
            out.push({ service: name, file: f.path, line: i + 1 });
          }
        }
      }
    }
  };
  scan(envFiles, true);
  scan(testFiles, false);
  return out;
}

// isEnvFile says whether a project path is an env file: `.env`, `.env.*` or
// `*.env`.
function isEnvFile(p: string): boolean {
  const b = base(p);
  return b.startsWith(".env") || b.endsWith(".env");
}

// readSearchable reads a regular text file of a sensible size through the
// guarded reader (rel is the path below root): valid UTF-8 without NUL bytes.
export function readSearchable(root: string, rel: string): string | null {
  const out = readGuarded(root, rel, {
    limit: maxServiceRefFileBytes,
    over: "refuse",
  });
  if (out.kind !== "ok" || out.data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      out.data,
    );
  } catch {
    return null;
  }
}

// hostVariable matches the names of the variables that hold a host: the name
// ends in HOST, HOSTNAME, ADDR, ADDRESS, SERVER, ENDPOINT, URL or URI, in any
// letter case.
const hostVariable = /(?:HOST|HOSTNAME|ADDR|ADDRESS|SERVER|ENDPOINT|URL|URI)$/i;

// portSuffix matches `:<port>`, what follows the name in a value name:<port>.
const portSuffix = /^:[0-9]{1,5}$/;

// lineRefersTo says whether a line names the Service as a host, which is one
// of these evidence kinds and nothing else (spec honest-test-results,
// "Service marks"): a URL host; in an env file the value `name` or
// `name:<port>` of a variable whose name ends in a host word (HOST, HOSTNAME,
// ADDR, ADDRESS, SERVER, ENDPOINT, URL, URI); in an env file the value
// `name:<port>` of any variable. A value that only equals the name under
// another variable (POSTGRES_USER=app, NODE_ENV=test) is no evidence.
function lineRefersTo(
  line0: string,
  name: string,
  host: RegExp,
  env: boolean,
): boolean {
  if (host.test(line0)) return true;
  if (!env) return false;
  const line = trimSpace(line0);
  if (line === "" || line.startsWith("#")) return false;
  const stripped = trimSpace(line.startsWith("export ") ? line.slice(7) : line);
  const [key, value, ok] = cut(stripped, "=");
  if (!ok) return false;
  const v = dotEnvValue(trimSpace(value), new Map());
  if (v === name) return hostVariable.test(trimSpace(key));
  return v.startsWith(name) && portSuffix.test(v.slice(name.length));
}

// urlHost matches `://name` or `://user:password@name` followed by the end of
// the host: a port, a path, a query, a fragment, a quote, white space or the
// end of the line. A longer name that starts the same way does not match, nor
// does a sub-domain of it. Credentials come first in the database URLs of
// most projects, so they must not hide the host. Go's \s is [\t\n\f\r ] and
// its `$` without (?m) is the end of the text.
function urlHost(name: string): RegExp {
  return new RegExp(
    "://(?:[^/?#@'\"`\\t\\n\\f\\r ]+@)?" +
      quoteMeta(name) +
      "(?:[:/?#'\"`\\t\\n\\f\\r ]|$)",
  );
}
