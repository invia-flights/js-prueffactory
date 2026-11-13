// Which package.json files are packages (spec 19, ticket 02, finding G13).
//
// A package.json that only marks the module type, such as
// `src/esm/package.json` with `{"type": "module"}`, is a marker, not a
// package: it has no `name`, no `scripts`, no dependency section and no
// lockfile beside it. Its files belong to the enclosing package, so it costs
// no install and no Context. It stays in the Snapshot, so its `type` still
// decides how Node and syntax.parse read the files below it.
//
// A marker with no package around it has nothing to belong to and stays a
// package. A manifest that cannot be read is a package too, with the
// Limitation that names the cause (see readManifest).
import { join } from "node:path";

import { lockfileNames } from "../lockfile/detect.ts";
import { Classifier, TestData } from "./classify.ts";
import { readManifest } from "./manifest.ts";

const manifestName = "package.json";

// packageKeys are the keys that make a manifest more than a marker. `workspaces`
// is one beyond the four the spec names: a folder that names its members is a
// workspace root, and the install of the members depends on it.
const packageKeys = [
  "name",
  "scripts",
  "workspaces",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundleDependencies",
  "bundledDependencies",
];

/**
 * isMarkerText says whether the text of a package.json (strict JSON, one
 * object, already checked by readManifest) has none of the keys that make a
 * package. Whether a lockfile sits beside it is for the caller to ask.
 */
export function isMarkerText(data: Uint8Array): boolean {
  const doc = JSON.parse(Buffer.from(data).toString("utf8")) as object;
  return !packageKeys.some((key) => Object.hasOwn(doc, key));
}

/**
 * PackageFolders decides, in path order, which package.json files are
 * packages. An enclosing folder is decided before the folders below it.
 */
export class PackageFolders {
  /** folders are the package folders decided so far, "." for the root. */
  readonly folders = new Set<string>();
  /** classifier knows the folders, so it tells Build output below them. */
  readonly classifier = new Classifier(this.folders);
  // above remembers, per folder, whether a package folder is at it or above.
  private readonly above = new Map<string, boolean>();

  private readonly root: string;
  private readonly paths: ReadonlySet<string>;

  /**
   * root is the project's folder; paths are the paths of all its files
   * (relative to the root), for the lockfiles beside a manifest.
   */
  constructor(root: string, paths: ReadonlySet<string>) {
    this.root = root;
    this.paths = paths;
  }

  /**
   * consider decides the package.json at path (relative to the root) and adds
   * its folder when it is a package. It returns whether it is one: a
   * manifest in Test data or directly in a build folder of a package is not,
   * and neither is a marker with a package around it.
   */
  consider(path: string): boolean {
    const folder =
      path === manifestName ? "." : path.slice(0, -manifestName.length - 1);
    if (this.classifier.classify(path) === TestData) return false;
    if (folder !== "." && this.classifier.inBuildFolder(folder)) return false;
    if (this.enclosed(folder) && this.isMarker(folder)) return false;
    this.folders.add(folder);
    this.above.set(folder, true);
    return true;
  }

  // enclosed says whether a package folder is above the folder.
  private enclosed(folder: string): boolean {
    if (folder === ".") return false;
    const chain: string[] = [];
    let current = folder;
    let result = this.folders.has(".");
    for (;;) {
      const slash = current.lastIndexOf("/");
      if (slash < 0) break;
      current = current.slice(0, slash);
      const known = this.above.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      if (this.folders.has(current)) {
        result = true;
        this.above.set(current, true);
        break;
      }
      chain.push(current);
    }
    for (const c of chain) this.above.set(c, result);
    return result;
  }

  // isMarker reads the manifest in the folder. A manifest that cannot be
  // read is no marker.
  private isMarker(folder: string): boolean {
    for (const name of lockfileNames.keys()) {
      if (this.paths.has(folder === "." ? name : `${folder}/${name}`)) {
        return false;
      }
    }
    const read = readManifest(
      this.root,
      folder === "." ? this.root : join(this.root, folder),
    );
    return read.kind === "ok" && isMarkerText(read.data);
  }
}
