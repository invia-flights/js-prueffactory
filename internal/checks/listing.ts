// The Listing: what `list-checks` shows. Its property names are the JSON
// names of `list-checks --format json`, as the result set's are report.json's.
import {
  type GeneratorScript,
  type InitCriterion,
  type InitEvidence,
  type Project,
  startable,
  type ServiceClass,
  type TestSetup,
} from "../discovery/discovery.ts";
import {
  array,
  bool,
  map,
  nullable,
  number,
  object,
  type ObjectShape,
  string,
} from "../gocompat/json.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { newRedactor } from "../redact/redact.ts";
import { composeLimitations } from "./compose_limitations.ts";
import type { Applicability } from "../resultset/types.ts";
import { ContextProject, StatusUnsupported } from "../resultset/types.ts";
import {
  shownArgument,
  shownEnvName,
  shownImage,
  shownPath,
  shownWord,
} from "./shown_text.ts";
import {
  CatalogVersion,
  type Entry,
  ExecutionProfile,
  Implemented,
  type Status,
} from "./catalog.ts";
import type { Check } from "./check.ts";
import {
  applicabilityFailedReason,
  applicabilityWarning,
  placements,
} from "./placement.ts";
import { type Selection, selected } from "./selection.ts";

/**
 * Listing is what `list-checks` shows: the whole Catalog, which Checks the
 * current Selection includes, and what each applies to in the project.
 */
export interface Listing {
  catalog_version: string;
  execution_profile: string;
  only: string[];
  exclude: string[];
  /**
   * fast says that --fast was given: selected then leaves out the Checks
   * that are skipped by --fast.
   */
  fast: boolean;
  checks: ListedCheck[];
  /**
   * prerequisites are the Checks that a Run of the Selection runs although
   * the Selection leaves them out, because a selected Check needs them
   * (`package.install` for a Check that needs the installed packages), in
   * Catalog order, each once however many Contexts it runs in. The secret
   * scan is not listed: every Run performs it. Empty when no Check needs one.
   */
  prerequisites: string[];
  /**
   * contexts lists the project Context and every package Context with the
   * Node runtime discovery chose for it.
   */
  contexts: ListedContext[];
  /**
   * services lists the compose services of the project's compose files, by
   * name, whether the Run starts them or not.
   */
  services: ListedService[];
}

/** ListedService is one compose service of the Listing. */
export interface ListedService {
  name: string;
  /**
   * file is the compose file whose definition the Run uses: the one that names
   * the image, else the one that defines the service.
   */
  file: string;
  /**
   * also_defined_in lists the other compose files of the project root that
   * name the service, sorted. Only the base file and its override file decide;
   * the others change nothing about it.
   */
  also_defined_in: string[];
  /** declared_image is the image as the deciding file names it. */
  declared_image: string;
  /** family is the test Service family, or "" for a service that is none. */
  family: string;
  /** started says whether the Run starts it for the Suites. */
  started: boolean;
  /** reason says why the Run does not start it, or "" when it does. */
  reason: string;
  /**
   * reason_code is the code of that reason (build_section, no_image,
   * service_environment_invalid ...), or "" when the Run starts it.
   */
  reason_code: string;
  /**
   * class is how the command of a service the Run does not start was
   * classified: application, test_runner, not_classified, init_service,
   * no_preparation or no_evidence. It is "" for a service the Run starts.
   */
  class: ServiceClass | "";
  /**
   * evidence is why the command ends by itself (completed_successfully,
   * script_name, file_name, migration_tool), empty when there is none and
   * for the excluded classes.
   */
  evidence: InitEvidence[];
  /** init_service is set when the service is an Init service. */
  init_service: ListedInitService | null;
  /**
   * used_as_host names, for a service the Run does not start, the packages
   * that use its name as a host (a URL host, a host variable or a name:port
   * value in an env file, a URL host in Test code), with the file and line of
   * the first evidence. A Suite of such a package is marked
   * service_not_started. Empty for a service the Run starts.
   */
  used_as_host: ListedHostUse[];
}

/** ListedHostUse is the evidence that one package uses a service as a host. */
export interface ListedHostUse {
  context_id: string;
  /** path is the package's path below the project root, "." for the root. */
  path: string;
  /** file is the project path of the file with the evidence. */
  file: string;
  /** line is its 1-based line. */
  line: number;
}

/** ListedInitService says what an Init service runs and prepares. */
export interface ListedInitService {
  /** command is what the service runs, or "" when it names none. */
  command: string;
  /** prepares names the Services the Run starts that it depends on. */
  prepares: string[];
  /** criteria say why its image counts as the project's own. */
  criteria: InitCriterion[];
}

/** ListedContext is one Context of the Listing. */
export interface ListedContext {
  id: string;
  kind: string;
  path: string;
  /**
   * node is the runtime of a package Context, or null for the project
   * Context and for a package whose Node version is unsupported.
   */
  node: ListedNode | null;
  /** node_unsupported says why the package's Node version is unsupported. */
  node_unsupported: string;
  /**
   * tests is how a package Context runs its tests, or null for the project
   * Context and for a package without tests.
   */
  tests: ListedTests | null;
  /**
   * generator_scripts are the scripts of a package Context that schema.drift
   * runs (README, "Generator scripts"), in name order. Empty for a package
   * without one and for the project Context.
   */
  generator_scripts: ListedGeneratorScript[];
  /**
   * limitations are the gaps Discovery found in what it read for a package
   * Context, such as test file patterns it did not expand. The project
   * Context has the compose_files_not_used Limitations of the compose files
   * that contributed nothing. Empty for a package without a gap. The Report
   * lists the same Limitations.
   */
  limitations: ListedLimitation[];
}

/**
 * ListedGeneratorScript is a generator script as list-checks shows it. Every
 * text comes from the project, so it is shown only when it looks harmless.
 */
export interface ListedGeneratorScript {
  /** name is the script's name, or a placeholder. */
  name: string;
  /** file is the file the script runs, relative to the package. */
  file: string;
  /** args are the arguments after the file. */
  args: string[];
  /** env holds the names of the variables the command sets, sorted. */
  env: string[];
}

/** ListedLimitation is a gap of Discovery with its reason code and text. */
export interface ListedLimitation {
  reason_code: string;
  message: string;
}

/** ListedTests is the test setup of a package as discovery read it. */
export interface ListedTests {
  /** script is the text of `scripts.test`, empty for a Mocha config file. */
  script: string;
  /** suites are the runner invocations, in the order they run. */
  suites: ListedSuite[];
  /** unsupported says why the tests cannot be run, or is null. */
  unsupported: ListedUnsupported | null;
  /**
   * left_out lists the steps of the test script that are not run because
   * another Check covers them.
   */
  left_out: ListedLeftOut[];
}

/** ListedSuite is one suite of a package. */
export interface ListedSuite {
  origin: string;
  runner: string;
  args: string[];
  /** env is null where Go's map was nil: a suite without variables. */
  env: Map<string, string> | null;
  dropped: string;
}

/** ListedUnsupported is the reason a package's tests are refused. */
export interface ListedUnsupported {
  code: string;
  reason: string;
}

/** ListedLeftOut is a step of the test script that is not run. */
export interface ListedLeftOut {
  step: string;
  script: string;
  /** kind is "lint", "type-check" or "format-check". */
  kind: string;
}

/** ListedNode is the Node runtime of a package Context. */
export interface ListedNode {
  version: string;
  source: string;
  variant: string;
  image: string;
  not_checked_versions: string[];
}

/** ListedCheck is one row of the Listing. */
export interface ListedCheck {
  id: string;
  family: string;
  status: Status;
  can_fire_gates: boolean;
  benchmark_area: string;
  selected: boolean;
  /**
   * skipped_by_fast says whether --fast leaves the Check out. It is shown
   * for planned Checks too, where it has no effect yet.
   */
  skipped_by_fast: boolean;
  /**
   * applicability has one entry per package or project Context. A planned
   * Check has none.
   */
  applicability: ListedApplicability[];
}

/** ListedApplicability is the Applicability of a Check in one Context. */
export interface ListedApplicability {
  context_id: string;
  kind: string;
  path: string;
  /**
   * applicability is tool_error when the Check failed while the tool decided
   * whether it applies; reason then says so, followed by the error's class.
   */
  applicability: Applicability | typeof ListedToolError;
  /**
   * status is "unsupported" when Discovery already decides that the Check ends
   * unsupported in this Context, and "" when the status is known only while
   * the Run goes on. reason_code and reason are then the ones the Run reports.
   */
  status: typeof StatusUnsupported | "";
  /** reason_code is the code of the status, or "" when there is none. */
  reason_code: string;
  reason: string;
}

/** ListedToolError is the applicability of a Check that failed while the tool decided whether it applies. */
export const ListedToolError = "tool_error";

const strings = array(string);

/** ListingShape is the JSON form of a Listing, field by field as Go's. */
export const ListingShape: ObjectShape = object<Listing>([
  ["catalog_version", string],
  ["execution_profile", string],
  ["only", strings],
  ["exclude", strings],
  ["fast", bool],
  ["prerequisites", strings],
  [
    "checks",
    array(
      object<ListedCheck>([
        ["id", string],
        ["family", string],
        ["status", string],
        ["can_fire_gates", bool],
        ["benchmark_area", string],
        ["selected", bool],
        ["skipped_by_fast", bool],
        [
          "applicability",
          array(
            object<ListedApplicability>([
              ["context_id", string],
              ["kind", string],
              ["path", string],
              ["applicability", string],
              ["status", string],
              ["reason_code", string],
              ["reason", string],
            ]),
          ),
        ],
      ]),
    ),
  ],
  [
    "contexts",
    array(
      object<ListedContext>([
        ["id", string],
        ["kind", string],
        ["path", string],
        [
          "node",
          nullable(
            object<ListedNode>([
              ["version", string],
              ["source", string],
              ["variant", string],
              ["image", string],
              ["not_checked_versions", strings],
            ]),
          ),
        ],
        ["node_unsupported", string],
        [
          "generator_scripts",
          array(
            object<ListedGeneratorScript>([
              ["name", string],
              ["file", string],
              ["args", strings],
              ["env", strings],
            ]),
          ),
        ],
        [
          "tests",
          nullable(
            object<ListedTests>([
              ["script", string],
              [
                "suites",
                array(
                  object<ListedSuite>([
                    ["origin", string],
                    ["runner", string],
                    ["args", strings],
                    ["env", map(string)],
                    ["dropped", string],
                  ]),
                ),
              ],
              [
                "unsupported",
                nullable(
                  object<ListedUnsupported>([
                    ["code", string],
                    ["reason", string],
                  ]),
                ),
              ],
              [
                "left_out",
                array(
                  object<ListedLeftOut>([
                    ["step", string],
                    ["script", string],
                    ["kind", string],
                  ]),
                ),
              ],
            ]),
          ),
        ],
        [
          "limitations",
          array(
            object<ListedLimitation>([
              ["reason_code", string],
              ["message", string],
            ]),
          ),
        ],
      ]),
    ),
  ],
  [
    "services",
    array(
      object<ListedService>([
        ["name", string],
        ["file", string],
        ["also_defined_in", strings],
        ["declared_image", string],
        ["family", string],
        ["started", bool],
        ["reason", string],
        ["reason_code", string],
        ["class", string],
        ["evidence", strings],
        [
          "init_service",
          nullable(
            object<ListedInitService>([
              ["command", string],
              ["prepares", strings],
              ["criteria", strings],
            ]),
          ),
        ],
        [
          "used_as_host",
          array(
            object<ListedHostUse>([
              ["context_id", string],
              ["path", string],
              ["file", string],
              ["line", number],
            ]),
          ),
        ],
      ]),
    ),
  ],
]);

/**
 * list builds the Listing from discovery data alone. implementation returns
 * the implementation of a Check ID, or undefined for a planned Check. warn
 * gets one line for every Check and Context where the Check failed while the
 * tool decided whether it applies. prerequisites are the IDs of the Checks
 * the Run of the Selection adds (the engine's plan knows them).
 */
export function list(
  proj: Project,
  entries: readonly Entry[],
  sel: Selection,
  implementation: (id: string) => Check | undefined,
  warn: (line: string) => void = () => undefined,
  prerequisites: readonly string[] = [],
): Listing {
  const l: Listing = {
    catalog_version: CatalogVersion,
    execution_profile: ExecutionProfile,
    only: [...sel.only],
    exclude: [...sel.exclude],
    fast: sel.fast,
    prerequisites: [...prerequisites],
    checks: [],
    contexts: [],
    services: listedServices(proj),
  };
  for (const c of proj.contexts) {
    const lc: ListedContext = {
      id: c.id,
      kind: c.kind,
      path: c.path,
      node: null,
      node_unsupported: "",
      tests: null,
      generator_scripts: (c.package?.generatorScripts ?? []).map(
        listedGeneratorScript,
      ),
      limitations: (c.package?.limitations ?? []).map((x) => ({
        reason_code: x.reason_code,
        message: x.message,
      })),
    };
    if (c.kind === ContextProject) {
      // The compose files belong to the project, not to a package.
      lc.limitations = composeLimitations(proj, newRedactor()).map((n) => ({
        reason_code: n.reason_code,
        message: n.message,
      }));
    }
    if (c.node !== null) {
      lc.node = {
        version: c.node.version,
        source: c.node.source,
        variant: c.node.variant,
        image: c.node.image,
        not_checked_versions: [...c.node.not_checked_versions],
      };
    }
    const unsupported = c.package?.nodeChoice.unsupported ?? null;
    if (unsupported !== null) {
      lc.node_unsupported = unsupported.reason;
    }
    if (c.package?.tests != null) {
      lc.tests = listedTests(c.package.tests);
    }
    l.contexts.push(lc);
  }
  for (const e of entries) {
    const row: ListedCheck = {
      id: e.id,
      family: e.family,
      status: e.status,
      can_fire_gates: e.canFireGates,
      benchmark_area: e.area,
      selected: selected(sel, e.id),
      skipped_by_fast: e.skippedByFast,
      applicability: [],
    };
    const impl = implementation(e.id);
    if (impl !== undefined && e.status === Implemented) {
      for (const p of placements(proj, e, impl)) {
        if (p.failure !== null) {
          warn(applicabilityWarning(e.id, p.context.id, p.failure));
        }
        row.applicability.push({
          context_id: p.context.id,
          kind: p.context.kind,
          path: p.context.path,
          applicability: p.failure === null ? p.applicability : ListedToolError,
          status: p.unsupported === null ? "" : StatusUnsupported,
          reason_code: p.unsupported?.code ?? "",
          reason:
            p.failure !== null
              ? applicabilityFailedReason(p.failure)
              : (p.unsupported?.reason ?? p.reason),
        });
      }
    }
    l.checks.push(row);
  }
  return l;
}

function listedGeneratorScript(g: GeneratorScript): ListedGeneratorScript {
  return {
    name: shownWord(g.name, "script name"),
    file: shownPath(g.file),
    args: g.args.map(shownArgument),
    env: sortStrings([...g.env.keys()]).map(shownEnvName),
  };
}

function listedServices(proj: Project): ListedService[] {
  const init = new Map(proj.initServices.map((s) => [s.name, s]));
  const classes = new Map(proj.serviceClasses.map((c) => [c.name, c]));
  return proj.services.map((s) => {
    const i = init.get(s.name);
    const c = classes.get(s.name);
    return {
      name: s.name,
      file: s.decidedBy,
      also_defined_in: [...s.alsoDefinedIn],
      declared_image: shownImage(s.declared),
      family: s.family,
      started: startable(s),
      reason: s.notStarted?.reason ?? "",
      reason_code: s.notStarted?.code ?? "",
      class: c?.class ?? "",
      evidence: [...(c?.evidence ?? [])],
      init_service:
        i === undefined
          ? null
          : {
              command: i.command,
              prepares: [...i.prepares],
              criteria: [...i.criteria],
            },
      used_as_host: usedAsHost(proj, s.name),
    };
  });
}

/** usedAsHost lists the packages whose files use the service as a host, in the order of the Contexts. */
function usedAsHost(proj: Project, service: string): ListedHostUse[] {
  const out: ListedHostUse[] = [];
  for (const pkg of proj.packages) {
    const ref = pkg.serviceRefs.find((r) => r.service === service);
    if (ref !== undefined) {
      out.push({
        context_id: pkg.contextID,
        path: pkg.path,
        file: ref.file,
        line: ref.line,
      });
    }
  }
  return out;
}

function listedTests(t: TestSetup): ListedTests {
  return {
    script: t.script,
    suites: t.suites.map((s) => ({
      origin: s.origin,
      runner: s.runner,
      args: [...s.args],
      // Go leaves a suite's map nil when the command sets no variable.
      env: s.env.size === 0 ? null : new Map(s.env),
      dropped: s.dropped,
    })),
    unsupported:
      t.unsupported === null
        ? null
        : { code: t.unsupported.code, reason: t.unsupported.reason },
    left_out: t.leftOut.map((l) => ({
      step: l.step,
      script: l.script,
      kind: l.kind,
    })),
  };
}
