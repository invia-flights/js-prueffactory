// The test Services in the Preparation phase and in the Report (Go:
// services.go).
import { redactedShorten } from "../checks/cut_redacted.ts";
import type { Redactor } from "../redact/redact.ts";
import {
  initServiceNotStarted,
  shownService,
} from "../checks/service_not_started.ts";
import { shownCommand, shownImage, shownPath } from "../checks/shown_text.ts";
import {
  type InitService,
  type Project,
  serviceEnvironmentInvalid,
  startable,
} from "../discovery/discovery.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { quote } from "../resultset/quote.ts";
import {
  composeFilesNotUsed,
  possibleInitService,
} from "../resultset/reason_codes.ts";
import { composeFiles } from "../checks/services.ts";
import type { Limitation, Service } from "../resultset/types.ts";
import {
  ServiceBlocked,
  ServiceInfrastructureError,
  ServiceNotStarted,
  ServiceStarted,
} from "../resultset/types.ts";
import { serviceFamilyNamed } from "../toolset/services.ts";
import { imageRef } from "../toolset/toolset.ts";
import type { ExecResult } from "./execution.ts";
import { type Planned, runnable } from "./plan.ts";
import { appendAll } from "../gocompat/append.ts";

/**
 * serviceImages returns the pinned images of the test Services, when any
 * planned execution will start them for its test suite. The Preparation
 * phase pulls them with the other images.
 */
export function serviceImages(
  planned: readonly Planned[],
  proj: Project,
): string[] {
  const used = planned.some(
    (p) => runnable(p) && p.check.usesServices?.(p.context) === true,
  );
  if (!used) {
    return [];
  }
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const s of proj.services.filter(startable)) {
    const f = serviceFamilyNamed(s.family);
    if (f !== undefined && !seen.has(imageRef(f.image))) {
      seen.add(imageRef(f.image));
      refs.push(imageRef(f.image));
    }
  }
  return refs;
}

// serviceRank orders the statuses a Service can have over the suites that
// used it: the Report shows the worst.
const serviceRank = new Map<string, number>([
  [ServiceNotStarted, 0],
  [ServiceStarted, 1],
  [ServiceBlocked, 2],
  [ServiceInfrastructureError, 3],
]);

/**
 * reportServices builds the Report's services and the Limitations that
 * belong to them. A Service the suites used is merged over its suites: all
 * their Context IDs, and the worst status with its reason. The project's
 * other compose services are listed as not started, with the reason.
 */
export function reportServices(
  results: readonly ExecResult[],
  proj: Project,
  redactor: Redactor,
): [Service[], Limitation[]] {
  const merged = new Map<string, Service>();
  for (const res of results) {
    for (const sv of res.services) {
      const cur = merged.get(sv.compose_service);
      if (cur === undefined) {
        merged.set(sv.compose_service, {
          ...sv,
          context_ids: [...sv.context_ids],
        });
        continue;
      }
      appendAll(cur.context_ids, sv.context_ids);
      if (
        (serviceRank.get(sv.status) ?? 0) > (serviceRank.get(cur.status) ?? 0)
      ) {
        cur.status = sv.status;
        cur.reason = sv.reason;
      }
      if (cur.image === null) {
        cur.image = sv.image;
        cur.image_digest = sv.image_digest;
      }
    }
  }

  const services: Service[] = [];
  const limits: Limitation[] = [];
  const inits = new Map(proj.initServices.map((i) => [i.name, i]));
  for (const sv of merged.values()) {
    sortStrings(sv.context_ids);
    services.push(sv);
  }
  for (const s of proj.services) {
    if (s.notStarted?.code === serviceEnvironmentInvalid) {
      limits.push({
        reason_code: serviceEnvironmentInvalid,
        check_id: "tests.existing",
        path: s.definedIn,
        message: `The Service ${shownService(s.name)} is not started: ${s.notStarted.reason}.`,
      });
    }
    if (merged.has(s.name)) {
      if (s.versionDiffers) {
        const f = serviceFamilyNamed(s.family);
        limits.push({
          reason_code: "service_version_differs",
          check_id: "tests.existing",
          path: s.file,
          message: `The compose file declares ${shownImage(s.declared)} for Service ${s.name}, but the Run starts the pinned ${f === undefined ? "" : `${f.image.repo}:${f.image.tag}`}, so tests that depend on the declared version may behave differently.`,
        });
      }
      continue;
    }
    services.push({
      family: s.family === "" ? "other" : s.family,
      compose_service: s.name,
      image: null,
      image_digest: null,
      declared_image: shownImage(s.declared),
      ...composeFiles(s),
      context_ids: [],
      status: ServiceNotStarted,
      reason: notStartedReason(s.notStarted?.reason, inits.get(s.name)),
    });
  }
  // A service that might prepare a Service while the tool could not tell is
  // named once; it marks nothing. The service of a class the tool did
  // classify (an application, a test runner) gets no Limitation.
  const defined = new Map(proj.services.map((s) => [s.name, s]));
  for (const c of proj.serviceClasses) {
    if (c.possiblyPrepares.length === 0) continue;
    limits.push({
      reason_code: possibleInitService,
      check_id: "tests.existing",
      path: defined.get(c.name)?.definedIn ?? null,
      message: `The compose service ${shownService(c.name)} may prepare the Service ${c.possiblyPrepares.map(shownService).join(", ")}, but its command gives no sign that it ends by itself, so it was not treated as an Init service.`,
    });
  }
  for (const p of proj.composeProblems) {
    limits.push({
      reason_code: "compose_file_unreadable",
      check_id: null,
      path: p.path,
      message: `The compose file ${shownPath(p.path)} was not read: ${composeProblemText(redactor, p.reason)}. Services it declares are missing from this Run.`,
    });
  }
  for (const n of proj.composeFilesNotUsed) {
    limits.push({
      reason_code: composeFilesNotUsed,
      check_id: null,
      path: n.path,
      message: n.message,
    });
  }
  return [services, limits];
}

/**
 * composeProblemText is why a compose file was not read, for a Limitation. The
 * reasons of discovery name no path of the host. What the YAML parser says
 * quotes text of the file, so it stands in a capped code span.
 */
function composeProblemText(redactor: Redactor, reason: string): string {
  const lead = "it is not valid YAML of the compose format: ";
  return reason.startsWith(lead)
    ? lead + quote(redactedShorten(redactor, reason.slice(lead.length), 200))
    : reason;
}

/**
 * notStartedReason says why the Run did not start a compose service. An Init
 * service also says which Service it prepares and what that does to the
 * suites that may use it, so that the Services list shows it for what it is.
 */
function notStartedReason(
  reason: string | undefined,
  init: InitService | undefined,
): string {
  const why =
    reason ?? "no test suite ran in this Run, so the Service was not needed";
  if (init === undefined) {
    return why;
  }
  const prepares = init.prepares.map(shownService).join(", ");
  const command =
    init.command === "" ? "" : ` (command ${shownCommand(init.command)})`;
  return `${why}; it is an Init service that prepares ${prepares}${command}, so the Suites that may use ${init.prepares.length > 1 ? "them" : prepares} are marked ${initServiceNotStarted} and their failed tests and hooks are not Gates`;
}
