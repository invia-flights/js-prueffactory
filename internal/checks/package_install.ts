// package.install (Go: package_install.go).
import type { Context, Package } from "../discovery/discovery.ts";
import { type ContainerResult, NetworkNone } from "../docker/driver.ts";
import { join } from "../gocompat/path.ts";
import { toLower, trimSpace, utf8Length } from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import type { Redactor } from "../redact/redact.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  type Artifact,
  ConfidenceConfirmed,
  type Finding,
  KindDefect,
  NotApplicable,
  SeverityError,
  StatusCompleted,
  StatusToolError,
  StatusUnsupported,
} from "../resultset/types.ts";
import { quote } from "../resultset/quote.ts";
import { newArtifact, newFinding } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import {
  redactedCutBytes,
  redactedLastBuffer,
  redactedOneLineTail,
} from "./cut_redacted.ts";
import { failedToRun } from "./helper_result.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import {
  classifyInstall,
  classifyLifecycleScripts,
  detailLines,
  type InstallVerdict,
  rootInstallEvents,
  rootScriptFailedMarker,
  shownCode,
} from "./package_install_npm.ts";
import { projectRegistry } from "./package_install_registry.ts";
import { shownPackage } from "./shown_text.ts";
import {
  addTestFileProbe,
  hasTestFileProbe,
  unprobedSuiteLimitations,
} from "./test_files_probe.ts";
import { appendAll } from "../gocompat/append.ts";

export const packageInstallID = "package.install";

// Where things are mounted in the install container, and the name of the
// cache volume that keeps npm's downloads between Runs.
export const workMount = "/work";
const npmCacheMount = "/npm-cache";
const npmCacheKind = "npm";
/**
 * maxInstallLog is the most of the npm log that goes into the Report. A
 * longer log keeps its end, where the error is.
 */
const maxInstallLog = 4 << 20;
const scriptsLogName = "npm-install-scripts.log";

/**
 * stripRootScripts is a Node program that takes the scripts out of the root
 * package.json, so that `npm rebuild`, which also builds the root package,
 * rebuilds the dependencies only. The root's own scripts run afterwards, in
 * npm's order, as `npm ci` runs them.
 */
const stripRootScripts =
  'const fs=require("fs");' +
  'const p=JSON.parse(fs.readFileSync("package.json","utf8").replace(/^\\uFEFF/,""));' +
  "delete p.scripts;p.gypfile=false;" +
  'fs.writeFileSync("package.json",JSON.stringify(p));';

/**
 * lifecycleScriptsCommand is what the second step of the install runs, in a
 * container that mounts the Working copy and no cache: the dependencies'
 * lifecycle scripts through `npm rebuild` (npm runs them in the same order as
 * after a download), then the root package's. `npm run` with --ignore-scripts
 * runs the one script it names and none of its pre and post scripts, which
 * are events of their own in the list.
 */
export const lifecycleScriptsCommand = [
  "sh",
  "-c",
  [
    "cp package.json /tmp/jspf-package.json || exit 1",
    "trap 'cp /tmp/jspf-package.json package.json' EXIT",
    `node -e '${stripRootScripts}' || exit 1`,
    "npm rebuild",
    "rc=$?",
    "cp /tmp/jspf-package.json package.json",
    "trap - EXIT",
    '[ "$rc" -eq 0 ] || exit "$rc"',
    `for e in ${rootInstallEvents.join(" ")}; do`,
    '  npm run "$e" --ignore-scripts --if-present || { rc=$?; ' +
      `echo "${rootScriptFailedMarker} $e" >&2; exit "$rc"; }`,
    "done",
  ].join("\n"),
];

// lifecycleScriptsShown is how the log names the second step.
const lifecycleScriptsShown = [
  "npm",
  "rebuild",
  "(then the root package's install scripts)",
];

/** maxScriptBytes is the most of a failing script that the Gate's message quotes. */
const maxScriptBytes = 200;

/**
 * packageInstall installs a package's dependencies the way CI would, in a
 * container of the package's Context on Docker's default bridge network,
 * into the Working copy of the Run. It uses the project's own .npmrc, npm's
 * download cache volume and no host environment variables.
 *
 * The install has two steps, so that no project code runs where the shared
 * npm cache is writable (spec secrets-and-containment, X13). The first runs
 * `npm ci --ignore-scripts --no-audit --no-fund`, or `npm install` for a
 * package without a lockfile, whose resulting lockfile becomes an artifact,
 * with the cache volume and outbound access. The second runs the lifecycle
 * scripts, with the Working copy and no cache volume. How npm's answer maps
 * to a status and a fault is in classifyInstall and classifyLifecycleScripts. Checks that need the installed dependencies list this one
 * as a prerequisite.
 */
export const packageInstall: Check = {
  applicability(_p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "package.install examines packages, and this is the project Context",
      ];
    }
    return [Applicable, unsupportedInstallReason(c)];
  },

  usesWorkingCopy() {
    return true;
  },

  images(c) {
    return nodeImages(c);
  },

  /**
   * run installs the dependencies and then probes the package's test suites
   * for the files their runners load, because the Checks that read File
   * classes wait for the end of this Check and nothing else can answer
   * before the install.
   */
  async run(signal, input) {
    const res = await install(signal, input);
    if (hasTestFileProbe(input.context)) {
      await addTestFileProbe(input, signal, res);
    } else if (input.context.package !== null) {
      const l = unprobedSuiteLimitations(input);
      if (l.length > 0) {
        appendAll((res.limitations ??= []), l);
      }
    }
    return res;
  },
};

register(packageInstallID, packageInstall);

/**
 * unsupportedInstallReason explains why a package cannot be installed, for
 * list-checks, or is empty when it can. A package whose install is
 * unsupported is unsupported for everything that needs the installed
 * dependencies.
 */
export function unsupportedInstallReason(c: Context): string {
  if (c.package?.installUnsupported == null) {
    return "";
  }
  return "unsupported: " + c.package.installUnsupported.reason;
}

/**
 * nodeImages is the images answer of Checks that run npm in the package's
 * image: none for a package that cannot be installed.
 */
export function nodeImages(c: Context): string[] {
  if (
    c.package === null ||
    c.node === null ||
    c.package.installUnsupported != null
  ) {
    return [];
  }
  return [c.node.image];
}

/** workPath is the folder of a package in the Working copy. */
export function workPath(pkg: Package): string {
  return pkg.path === "." ? workMount : workMount + "/" + pkg.path;
}

/**
 * npmEnv is the only environment of an npm container. Nothing of the host's
 * environment gets in. The log is written at level http so that what the
 * install fetched is recorded.
 */
export function npmEnv(
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    npm_config_update_notifier: "false",
    npm_config_progress: "false",
    npm_config_loglevel: "http",
    ...extra,
  };
}

/**
 * producedLockfileKey is where package.install leaves the lockfile it
 * produced for a package without one, for security.dependencies (Go: in
 * security_dependencies.go).
 */
export function producedLockfileKey(contextID: string): string {
  return "npm-lockfile/" + contextID;
}

async function install(signal: AbortSignal, input: Input): Promise<Result> {
  const pkg = input.context.package;
  const u = pkg?.installUnsupported;
  if (u != null) {
    return { status: StatusUnsupported, reasonCode: u.code, reason: u.reason };
  }
  const node = input.context.node;
  if (pkg === null || node === null) {
    return {
      status: StatusUnsupported,
      reason: "the package has no Node runtime to install with",
    };
  }
  const res: Result = { status: StatusCompleted };
  const drv = input.docker;
  if (drv === null) {
    return failedToRun(res, new Error("no Docker driver is configured"));
  }
  const image = node.image;
  const suffix = toLower(input.context.id);

  let cache: string;
  let v: ContainerResult;
  try {
    cache = await drv.cacheVolume(signal, npmCacheKind);
    // The npm bundled with the image, never npm@latest. Its version goes
    // into the Context.
    v = await drv.runContainer(signal, {
      name: "npmversion-" + suffix,
      image,
      cmd: ["npm", "--version"],
      env: npmEnv(),
      network: NetworkNone,
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  const npmVersion = trimSpace(goString(v.stdout));
  if (v.exitCode !== 0 || npmVersion === "") {
    res.status = StatusToolError;
    res.reasonCode = "npm_missing";
    res.reason = `\`npm --version\` exited with ${String(v.exitCode)} in the Node image: ${redactedOneLineTail(input.redactor, goString(v.stderr), 400)}`;
    return res;
  }
  res.npmVersion = npmVersion;

  // No lifecycle script runs in this step: it is the only one with the cache
  // volume, so the volume holds what npm wrote and nothing a script wrote.
  const cmd = ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"];
  if (pkg.npmLockfile === "") {
    cmd[1] = "install";
  }
  res.command = cmd;
  let c: ContainerResult;
  try {
    c = await drv.runContainer(signal, {
      name: "install-" + suffix,
      image,
      cmd,
      env: npmEnv({ npm_config_cache: npmCacheMount }),
      workDir: workPath(pkg),
      // The install runs on Docker's default bridge, with outbound access,
      // as the Preparation phase allows.
      preparation: true,
      mounts: [
        { volume: input.workVolume, path: workMount },
        { volume: cache, path: npmCacheMount },
      ],
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  res.tool = { name: "npm", version: npmVersion, exit_code: c.exitCode };
  res.artifacts = [
    installLogArtifact(input.redactor, input.context.id, cmd, c),
  ];

  const verdict = classifyInstall(
    input.redactor,
    c.exitCode,
    c.oomKilled,
    goString(c.stderr),
    {
      stdout: goString(c.stdout),
      packageDir: workPath(pkg),
      registry: projectRegistry(input),
    },
  );
  res.status = verdict.status;
  res.reasonCode = verdict.reasonCode;
  res.reason = verdict.reason;
  if (verdict.projectFault) {
    res.findings = [installFinding(input, verdict, `\`${cmd.join(" ")}\``)];
    res.reasonCode = "";
    res.reason = "";
    return res;
  }
  if (verdict.status !== StatusCompleted) {
    return res;
  }

  // The lifecycle scripts run where project code may write to the Working
  // copy of the Run and to nothing else that outlives it.
  let scripts: ContainerResult;
  try {
    scripts = await drv.runContainer(signal, {
      name: "scripts-" + suffix,
      image,
      cmd: lifecycleScriptsCommand,
      env: npmEnv(),
      workDir: workPath(pkg),
      // The scripts keep the outbound access they have in a CI install: many
      // download a binary.
      preparation: true,
      mounts: [{ volume: input.workVolume, path: workMount }],
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  res.artifacts.push(
    commandLogArtifact(
      input.redactor,
      join("artifacts", packageInstallID, input.context.id, scriptsLogName),
      lifecycleScriptsShown,
      scripts,
    ),
  );
  const scriptsVerdict = classifyLifecycleScripts(
    input.redactor,
    scripts.exitCode,
    scripts.oomKilled,
    goString(scripts.stderr),
    {
      stdout: goString(scripts.stdout),
      packageDir: workPath(pkg),
      registry: projectRegistry(input),
    },
  );
  if (
    scriptsVerdict.status !== StatusCompleted ||
    scriptsVerdict.projectFault
  ) {
    res.tool = {
      name: "npm",
      version: npmVersion,
      exit_code: scripts.exitCode,
    };
    res.status = scriptsVerdict.status;
    res.reasonCode = scriptsVerdict.reasonCode;
    res.reason = scriptsVerdict.reason;
    if (scriptsVerdict.projectFault) {
      res.findings = [
        installFinding(
          input,
          scriptsVerdict,
          "The lifecycle scripts of the install (`npm rebuild`, then the root package's install scripts)",
        ),
      ];
      res.reasonCode = "";
      res.reason = "";
    }
    return res;
  }
  if (pkg.npmLockfile !== "") {
    return res;
  }

  // npm install wrote a lockfile into the Working copy. It is an artifact,
  // so the attempt can be reproduced, and later Checks can read it.
  let lock: ContainerResult;
  try {
    lock = await drv.runContainer(signal, {
      name: "lockfile-" + suffix,
      image,
      cmd: ["cat", workPath(pkg) + "/package-lock.json"],
      mounts: [{ volume: input.workVolume, path: workMount, readOnly: true }],
      network: NetworkNone,
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  if (lock.exitCode !== 0) {
    res.limitations = [
      {
        reason_code: "lockfile_not_produced",
        message:
          "npm install did not write a package-lock.json, for example because the project's .npmrc sets package-lock=false",
        check_id: packageInstallID,
        path: join(pkg.path, "package.json"),
      },
    ];
    return res;
  }
  if (lock.stdoutTruncated === true) {
    // A lockfile cut at the limit would be scanned in part.
    res.limitations = [
      {
        reason_code: "lockfile_not_produced",
        message:
          "npm install wrote a package-lock.json larger than the Docker wrapper keeps (32 MiB), so it is not kept as an artifact and not scanned",
        check_id: packageInstallID,
        path: join(pkg.path, "package.json"),
      },
    ];
    return res;
  }
  // security.dependencies scans this lockfile.
  input.shared?.put(producedLockfileKey(input.context.id), lock.stdout);
  res.artifacts.push(
    newArtifact({
      path: join(
        "artifacts",
        packageInstallID,
        input.context.id,
        "package-lock.json",
      ),
      media_type: "application/json",
      content: lock.stdout,
    }),
  );
  return res;
}

/**
 * installLogArtifact is the npm log of an install: the command, its exit
 * code and what it wrote to its two output streams.
 */
function installLogArtifact(
  redactor: Redactor,
  contextID: string,
  cmd: readonly string[],
  c: ContainerResult,
): Artifact {
  return commandLogArtifact(
    redactor,
    join("artifacts", packageInstallID, contextID, "npm-install.log"),
    cmd,
    c,
  );
}

/**
 * commandLogArtifact is the log of a container's command at the given path
 * in the report folder. A log over maxInstallLog keeps its end, where the
 * error is. The output streams go in as bytes, as Go wrote them.
 */
export function commandLogArtifact(
  redactor: Redactor,
  artifactPath: string,
  cmd: readonly string[],
  c: ContainerResult,
): Artifact {
  const whole = Buffer.concat([
    Buffer.from(
      `$ ${cmd.join(" ")}\nexit code: ${String(c.exitCode)}\n\n--- stderr ---\n`,
    ),
    c.stderr,
    Buffer.from("\n--- stdout ---\n"),
    c.stdout,
  ]);
  // The known values are replaced in the whole log first: a secret that the
  // cut would split no longer matches.
  const {
    content: kept,
    cut,
    redacted,
  } = redactedLastBuffer(redactor, whole, maxInstallLog);
  const content = cut
    ? Buffer.concat([
        Buffer.from("[the start of this log was cut; the last 4 MiB follow]\n"),
        kept,
      ])
    : kept;
  return newArtifact({
    path: artifactPath,
    media_type: "text/plain; charset=utf-8",
    content,
    truncated: cut,
    redacted,
  });
}

/**
 * installFinding is the Gate Finding of an install that failed for a reason
 * in the project's files.
 */
function installFinding(
  input: Input,
  v: InstallVerdict,
  subject: string,
): Finding {
  const pkg = input.context.package;
  const manifest = join(pkg?.path ?? ".", "package.json");
  const detail = detailLines(v.evidence, 4);
  // The tool's words, the error code when it looks like one, and the failing
  // script as a code span of at most maxScriptBytes. npm's lines and the
  // script's output are project text: they are Evidence.
  const evidence = [untrusted("tool_output", v.evidence, "npm")];
  let message =
    v.npmCode === ""
      ? `${subject} failed.`
      : `${subject} failed with the npm error ${shownCode(v.npmCode)}.`;
  // A script of a dependency is named with the dependency; the project's own
  // is named alone.
  const owner =
    v.dependency === ""
      ? ""
      : ` of the dependency ${shownPackage(v.dependency)}`;
  if (v.script !== "") {
    const cut = utf8Length(v.script) > maxScriptBytes;
    message += ` The script ${quote(redactedCutBytes(input.redactor, v.script, maxScriptBytes))}${cut ? " (cut)" : ""}${owner} failed.`;
    evidence.push(untrusted("script", v.script, "npm"));
  } else if (owner !== "") {
    message += ` A script${owner} failed.`;
  }
  if (v.scriptOutput !== "") {
    evidence.push(untrusted("script_output", v.scriptOutput, "npm"));
  }
  message += ` ${v.scriptOutput !== "" ? "npm's lines and the script's output are" : "npm's lines are"} in the Evidence.`;
  return newFinding({
    check_id: packageInstallID,
    context_id: input.context.id,
    rule_id: v.rule,
    fingerprint: newFingerprint(
      packageInstallID,
      v.rule,
      manifest,
      v.npmCode + " " + detail,
    ),
    kind: KindDefect,
    severity: SeverityError,
    confidence: ConfidenceConfirmed,
    gate: true,
    title: v.title,
    message,
    locations: [input.location("primary", manifest, 0, 0)],
    evidence,
    reproduction: input.reproduction(packageInstallID),
    limitations: [],
  });
}
