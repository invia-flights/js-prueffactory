// The install recipe of the toolset volume: what the install container runs
// (`npm ci`, the Helm download, the marker of a finished install) and the
// environment it runs with. It lives here, and not with the code that starts
// the container, so that the toolset version can cover it: a volume is named
// after the version and reused by every Run that finds it complete, so a
// change of the recipe has to change the version (spec 25, ticket 18; Go:
// helm.go for the Helm part).
import { createHash } from "node:crypto";

import { quote } from "../gocompat/fmt.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { Helm, type HelmBinary } from "./helm.ts";
import { record } from "./toolset.ts";

/** MountPath is where Checks mount the toolset volume. */
export const MountPath = "/toolset";
/** HelmBin is the Helm binary the install downloads. It is a static binary that runs in the pinned Alpine image. */
export const HelmBin = MountPath + "/bin/helm";
/**
 * completeMarker is written as the last step of an install. Its content is
 * the toolset version, so a half-filled volume is never mistaken for a
 * finished one.
 */
export const completeMarker = ".jspf-complete";
/** installEnv is the environment of the install container, besides the toolset version. */
export const installEnv: Readonly<Record<string, string>> = {
  NPM_CONFIG_UPDATE_NOTIFIER: "false",
};

/**
 * helmChecksumMarker is what the install script prints when the downloaded
 * Helm archive does not match the pinned checksum.
 */
export const helmChecksumMarker = "JSPF_HELM_CHECKSUM_MISMATCH";

/**
 * safeWord is what a pinned URL or checksum may contain, so that it can sit
 * in single quotes of the install script without any escaping.
 */
const safeWord = /^[A-Za-z0-9:/._-]+$/;

const cases: Readonly<Record<string, string>> = {
  amd64: "x86_64|amd64",
  arm64: "aarch64|arm64",
};

/**
 * helmInstallScript downloads the pinned Helm release for the architecture
 * of the install container, verifies its SHA-256 and installs the binary at
 * HelmBin. It stops at the first failure and never installs an unverified
 * binary.
 */
export function helmInstallScript(h: HelmBinary): string {
  const archs = sortStrings([...h.downloads.keys()]);
  let b = `case "$(uname -m)" in `;
  for (const a of archs) {
    const d = h.downloads.get(a);
    const pattern = cases[a];
    if (
      d === undefined ||
      pattern === undefined ||
      !safeWord.test(d.url) ||
      !safeWord.test(d.sha256) ||
      !safeWord.test(a)
    ) {
      throw new Error(
        `toolvolume: the Helm download for ${quote(a)} is not usable`,
      );
    }
    b += `${pattern}) ARCH='${a}'; URL='${d.url}'; SUM='${d.sha256}';; `;
  }
  b += `*) echo "no pinned Helm download for $(uname -m)" >&2; exit 1;; esac && `;
  b += `curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o /tmp/helm.tar.gz "$URL" && `;
  b += `{ echo "$SUM  /tmp/helm.tar.gz" | sha256sum -c - >/dev/null 2>&1 || { echo "${helmChecksumMarker}: the Helm archive does not match its pinned checksum" >&2; exit 1; }; } && `;
  b += `mkdir -p /tmp/helm ${MountPath}/bin && tar -xzf /tmp/helm.tar.gz -C /tmp/helm "linux-$ARCH/helm" && `;
  b += `install -m 0755 "/tmp/helm/linux-$ARCH/helm" ${HelmBin} && rm -rf /tmp/helm /tmp/helm.tar.gz`;
  return b;
}

/**
 * installScript is the shell script of the install container: the npm tools
 * from the lockfile, the pinned Helm, and the marker that says the volume is
 * whole. runScripts is true when a tool of the table needs its lifecycle
 * scripts; the install runs without them otherwise.
 */
export function installScript(helm: HelmBinary, runScripts: boolean): string {
  let npmCI = "npm ci --no-audit --no-fund";
  if (!runScripts) {
    npmCI += " --ignore-scripts";
  }
  return `${npmCI} && ${helmInstallScript(helm)} && printf %s "$JSPF_TOOLSET_VERSION" > ${MountPath}/${completeMarker}`;
}

// The toolset version hashes the recipe: the script of both kinds of install
// with the pinned Helm, and the environment. The files that the container gets
// are the manifest and the lockfile, which the table records through the
// lockfile's hash.
record(
  "install/recipe",
  createHash("sha256")
    .update(
      [
        installScript(Helm, false),
        installScript(Helm, true),
        JSON.stringify(installEnv),
      ].join("\n"),
    )
    .digest("hex"),
);
