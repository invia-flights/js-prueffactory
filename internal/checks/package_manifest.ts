// package.manifest parses each package's package.json and lockfile on the
// host-side Snapshot copy (Go: package_manifest.go). It needs no container,
// so it has no images. The parsing lives in internal/lockfile, which the other
// lockfile Checks share.
//
// Gates (the Check judges the lockfile as `npm ci` does, spec 18, X1): a
// package.json or lockfile that does not parse, a dependency the lockfile
// installs nothing for, a semver range that the locked version does not
// satisfy, and an alias whose locked package is another one.
//
// Warnings: no lockfile, lockfiles of several package managers, and a git,
// URL or file specifier, or a range over 256 bytes, that differs from the one
// the lockfile's root entry records (the Check cannot judge those). A range
// over 256 bytes that the root entry records unchanged leaves the Limitation
// lockfile_range_not_judged.
//
// A lockfile this release cannot read (version 1, another package manager,
// workspaces) is no defect: the Check is partial and says why.
import { readFailure } from "../gocompat/os.ts";
import { base, join } from "../gocompat/path.ts";
import {
  check as checkConsistency,
  maxRangeBytes,
  type Mismatch,
  RangeNotJudged,
  SpecifierChanged,
  SpecifierMismatch,
  MissingDependency,
} from "../lockfile/consistency.ts";
import { type Loaded, manifestTooLarge } from "../lockfile/load.ts";
import { SyntaxError } from "../lockfile/lockfile.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  ConfidenceConfirmed,
  ConfidenceSuspected,
  type Finding,
  KindDefect,
  type Limitation,
  type Location,
  type Metric,
  NotApplicable,
  SeverityError,
  SeverityWarning,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
  StatusUnsupported,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { loadPackage } from "./lockfile_support.ts";
import { ruleLockfileMissing } from "./names.ts";
import { errTooLarge } from "./readcap.ts";
import {
  shownDependencySpecifier,
  shownPackage,
  shownPath,
  shownRange,
  shownVersion,
} from "./shown_text.ts";

export const packageManifestID = "package.manifest";

// Rule IDs of package.manifest.
const ruleManifestInvalid = "manifest-invalid";
const ruleLockfileInvalid = "lockfile-invalid";
const ruleMissingDependency = "lockfile-missing-dependency";
const ruleSpecifierMismatch = "lockfile-specifier-mismatch";
const ruleSpecifierChanged = "lockfile-specifier-changed";
const ruleMultipleLockfiles = "lockfile-multiple-managers";
const packageManagerMetricID = "package_manager";

export const packageManifest: Check = {
  applicability(_p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "package.manifest examines packages, and this is the project Context",
      ];
    }
    return [Applicable, ""];
  },

  run(_signal, input) {
    return Promise.resolve(runManifest(input));
  },
};

register(packageManifestID, packageManifest);

function runManifest(input: Input): Result {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("package.manifest runs in package Contexts only");
  }
  const res: Result & { findings: Finding[] } = {
    status: StatusCompleted,
    findings: [],
  };
  const rel = (name: string): string => join(pkg.path, name);
  const loaded = loadPackage(input);

  if (loaded.manifestErr === errTooLarge) {
    return {
      status: StatusUnsupported,
      reasonCode: manifestTooLarge.code,
      reason: manifestTooLarge.reason,
    };
  }
  if (loaded.manifestErr !== null) {
    if (!(loaded.manifestErr instanceof SyntaxError)) {
      return readFailed(res, rel("package.json"), loaded.manifestErr);
    }
    res.findings.push(
      syntaxFinding(
        input,
        ruleManifestInvalid,
        rel("package.json"),
        "package.json does not parse",
        loaded.manifestErr,
      ),
    );
  }
  if (loaded.lockErr !== null) {
    if (!(loaded.lockErr instanceof SyntaxError)) {
      return readFailed(res, rel(loaded.lockfileName), loaded.lockErr);
    }
    res.findings.push(
      syntaxFinding(
        input,
        ruleLockfileInvalid,
        rel(loaded.lockfileName),
        "The lockfile is broken",
        loaded.lockErr,
      ),
    );
  }

  if (loaded.manifest !== null && loaded.lock !== null) {
    let notJudged = 0;
    for (const m of checkConsistency(loaded.manifest, loaded.lock)) {
      if (m.kind === RangeNotJudged) {
        notJudged++;
        continue;
      }
      res.findings.push(
        mismatchFinding(input, m, rel("package.json"), loaded.lockfileName),
      );
    }
    if (notJudged > 0) {
      res.limitations = [
        {
          reason_code: "lockfile_range_not_judged",
          message: rangesNotJudgedMessage(notJudged),
          check_id: packageManifestID,
          path: rel(loaded.lockfileName),
        },
      ];
    }
  }
  if (loaded.lockfiles.length === 0) {
    res.findings.push(noLockfileFinding(input, rel("package.json")));
  }
  if (loaded.managers().length > 1) {
    res.findings.push(multipleLockfilesFinding(input, loaded, rel));
  }

  res.metrics = [packageManagerMetric(loaded)];

  // A lockfile the Check cannot read is a gap, not a defect. A missing or
  // broken lockfile is already reported as a Finding above.
  const u = loaded.unsupported;
  if (u !== null && u.code !== "no_lockfile" && u.code !== "lockfile_invalid") {
    res.status = StatusPartial;
    res.reasonCode = u.code;
    res.reason = u.reason;
    const lim: Limitation = {
      reason_code: u.code,
      message: u.reason,
      check_id: packageManifestID,
      path: loaded.lockfileName === "" ? null : rel(loaded.lockfileName),
    };
    res.limitations = [...(res.limitations ?? []), lim];
  }
  return res;
}

// rangesNotJudgedMessage is the fixed text of the Limitation for dependencies
// whose range is longer than the matcher takes (maxRangeBytes) and that the
// lockfile records unchanged: no Finding says anything about them.
function rangesNotJudgedMessage(count: number): string {
  const many =
    count === 1 ? "dependency whose range is" : "dependencies whose range is";
  const them = count === 1 ? "it" : "them";
  return `package.json declares ${String(count)} ${many} longer than ${String(maxRangeBytes)} bytes; the tool did not judge ${them}, so whether the lockfile satisfies ${them} is not decided.`;
}

// readFailed turns a file that exists but cannot be read into a tool error.
// The reason names the project path and the cause, never a path of the host.
function readFailed(res: Result, file: string, err: Error): Result {
  res.status = StatusToolError;
  res.reasonCode = "read_failed";
  res.reason = `cannot read ${shownPath(file)}: ${readFailure(err)}`;
  return res;
}

// manifestFinding fills the fields every package.manifest Finding shares.
function manifestFinding(
  input: Input,
  rule: string,
  fingerprintText: string,
  file: string,
): Finding {
  return newFinding({
    check_id: packageManifestID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(packageManifestID, rule, file, fingerprintText),
    kind: KindDefect,
    confidence: ConfidenceConfirmed,
    reproduction: input.reproduction(packageManifestID),
  });
}

function syntaxFinding(
  input: Input,
  rule: string,
  file: string,
  title: string,
  se: SyntaxError,
): Finding {
  const f = manifestFinding(input, rule, title, file);
  f.severity = SeverityError;
  f.gate = true;
  f.title = title;
  if (se.detailHoldsProjectText) {
    // The parser's message names a key of the file: the Evidence has it.
    f.message =
      "npm cannot read this file, so nothing can be installed from it. A field has the wrong type; the parser's message is in the Evidence.";
    f.evidence = [untrusted("parser_message", se.detail, "package.json")];
  } else {
    f.message = `npm cannot read this file, so nothing can be installed from it: ${se.detail}.`;
  }
  f.locations = [input.location("primary", file, se.line, se.column)];
  return f;
}

function mismatchFinding(
  input: Input,
  m: Mismatch,
  manifestFile: string,
  lockName: string,
): Finding {
  if (m.kind === SpecifierChanged) {
    return changedFinding(input, m, manifestFile, lockName);
  }
  const rule =
    m.kind === SpecifierMismatch
      ? ruleSpecifierMismatch
      : ruleMissingDependency;
  const f = manifestFinding(
    input,
    rule,
    m.section + " " + m.name,
    manifestFile,
  );
  f.severity = SeverityError;
  f.gate = true;
  f.expected = m.specifier;
  f.locations = [input.location("primary", manifestFile, 0, 0)];
  f.evidence = [
    untrusted("dependency_name", m.name, "package.json"),
    untrusted("dependency_range", m.specifier, "package.json"),
  ];
  // The name and the range are project text: the message shows them only
  // when they look like a name and a range.
  const dep = `${shownPackage(m.name)}@${shownRange(m.specifier)}`;
  if (m.kind === MissingDependency) {
    f.title = "The lockfile does not contain a dependency of package.json";
    f.message = `${base(manifestFile)} declares ${dep} in ${m.section}, but ${lockName} does not install it, so \`npm ci\` fails.`;
    f.actual = "not in " + lockName;
  } else if (m.lockName !== "") {
    f.title = "The locked package is not the target of an alias";
    f.message = `${base(manifestFile)} declares ${dep} in ${m.section}, but ${lockName} installs the package ${shownPackage(m.lockName)} there, so \`npm ci\` refuses the lockfile.`;
    f.actual = m.lockName;
    f.evidence.push(untrusted("locked_package", m.lockName, lockName));
  } else {
    f.title = "The locked version does not satisfy a dependency range";
    f.message = `${base(manifestFile)} declares ${dep} in ${m.section}, but ${lockName} locks version ${shownVersion(m.lockVersion)}, which does not satisfy ${shownRange(m.specifier)}, so \`npm ci\` refuses the lockfile.`;
    f.actual = m.lockVersion;
    f.evidence.push(untrusted("locked_version", m.lockVersion, lockName));
  }
  return f;
}

// changedFinding is the warning for a specifier the Check cannot judge (a git
// reference, a URL, a file path, or a range over 256 bytes) that differs from
// the specifier the lockfile's root entry records. It claims no failure: npm
// may re-resolve the dependency and refuse the lockfile, or accept it.
function changedFinding(
  input: Input,
  m: Mismatch,
  manifestFile: string,
  lockName: string,
): Finding {
  const f = manifestFinding(
    input,
    ruleSpecifierChanged,
    m.section + " " + m.name,
    manifestFile,
  );
  f.severity = SeverityWarning;
  f.gate = false;
  f.confidence = ConfidenceSuspected;
  f.title = "A dependency specifier changed since the lockfile was written";
  f.expected = m.specifier;
  f.locations = [input.location("primary", manifestFile, 0, 0)];
  f.evidence = [
    untrusted("dependency_name", m.name, "package.json"),
    untrusted("dependency_range", m.specifier, "package.json"),
  ];
  const dep = `${shownPackage(m.name)}@${shownDependencySpecifier(m.specifier)}`;
  const recorded =
    m.lockSpecifier === ""
      ? `${lockName} records no specifier for it`
      : `${lockName} records ${shownDependencySpecifier(m.lockSpecifier)}`;
  if (m.lockSpecifier !== "") {
    f.actual = m.lockSpecifier;
    f.evidence.push(untrusted("lockfile_range", m.lockSpecifier, lockName));
  }
  f.message = `${base(manifestFile)} declares ${dep} in ${m.section}, but ${recorded}. The tool cannot tell whether the lockfile still fits this specifier, so \`npm ci\` may or may not accept the lockfile. Run \`npm install\` to write the lockfile again.`;
  return f;
}

function noLockfileFinding(input: Input, manifestFile: string): Finding {
  const f = manifestFinding(
    input,
    ruleLockfileMissing,
    "no lockfile",
    manifestFile,
  );
  f.severity = SeverityWarning;
  f.title = "The package has no lockfile";
  f.message =
    "Without a lockfile, `npm install` resolves the newest matching versions, so two Runs can install different code. Commit a package-lock.json.";
  f.locations = [input.location("primary", manifestFile, 0, 0)];
  return f;
}

function multipleLockfilesFinding(
  input: Input,
  l: Loaded,
  rel: (name: string) => string,
): Finding {
  const names: string[] = [];
  const locations: Location[] = [];
  for (const lf of l.lockfiles) {
    names.push(lf.name);
    const role = locations.length === 0 ? "primary" : "related";
    locations.push(input.location(role, rel(lf.name), 0, 0));
  }
  const f = manifestFinding(
    input,
    ruleMultipleLockfiles,
    names.join(" "),
    rel("package.json"),
  );
  f.severity = SeverityWarning;
  f.title = "Lockfiles of several package managers";
  f.message = `The package holds ${names.join(", ")}. Only one of them is kept up to date, and it is unclear which versions are meant. Treated as a ${l.manager} package.`;
  f.locations = locations;
  return f;
}

// packageManagerMetric records the detected manager. The Report schema has
// no field for it yet, so it goes into a Metric without a value and with the
// answer as its reason.
function packageManagerMetric(l: Loaded): Metric {
  let by: string;
  switch (l.source) {
    case "lockfile":
      by =
        "found by " +
        l.lockfiles
          .filter((lf) => lf.manager === l.manager)
          .map((lf) => lf.name)
          .join(", ");
      break;
    case "packageManager":
      by = "found by the packageManager field";
      break;
    case "deno.json":
      by = "found by deno.json";
      break;
    default:
      by = "assumed: no lockfile and no packageManager field";
  }
  return {
    id: "",
    check_id: "",
    context_id: "",
    name: packageManagerMetricID,
    value: null,
    reason: `${l.manager} (${by})`,
    unit: "name",
  };
}
