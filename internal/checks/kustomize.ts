// The files that a `kustomization` file names as patches or components
// (spec 19, ticket 25, finding P13). A patch is a partial resource: a
// Deployment with a `replicas` and nothing else has a top-level apiVersion and
// kind and fails kubeconform's schema, although Kustomize merges it into a
// complete one. repository.kubernetes leaves these files out and names them
// in the Limitation `kustomize_patches_not_validated`.
//
// A kustomization file is `kustomization.yaml` or `kustomization.yml`, outside
// node_modules, Test data and Build output. The reader looks at the top-level
// keys `patches`, `patchesStrategicMerge`, `patchesJson6902` and `components`
// and takes the `path` of a mapping or the text of a string. A text with a
// line break is an inline patch and names no file. A path is relative to the
// folder of the kustomization file; it is never opened: it is cleaned and
// looked up among the files of the project, so a path that is absolute, leaves
// the project or is a URL names nothing, whatever it points to on the host.
// Nothing keeps the entries of a file: an entry that names no file of the
// project is dropped at once, so a file with 100,000 entries costs the time to
// read it and holds only the files it names. An alias names nothing (the
// reader never expands one). A kustomization file that nests deeper than
// maxDocumentDepth levels is not read: document_depth.ts names it, and a file
// over maxProjectFileBytes is named by readcap.ts.
import type { Project } from "../discovery/discovery.ts";
import { BuildOutput } from "../discovery/discovery.ts";
import { dir, isAbs, join, base } from "../gocompat/path.ts";
import { sortStrings } from "../gocompat/strings.ts";
import type { Limitation } from "../resultset/types.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { cutList } from "./cut_text.ts";
import { nodesTooDeep } from "./document_depth.ts";
import { errTooLarge, maxProjectFileBytes, readCapped } from "./readcap.ts";
import { candidates } from "./repo_targets.ts";
import { shownPath } from "./shown_text.ts";
import { decodeYAMLDocuments } from "./structured_parse.ts";
import type { Turns } from "./turns.ts";

/** reasonKustomizePatches is the Limitation code for the patches left out. */
export const reasonKustomizePatches = "kustomize_patches_not_validated";

/** KustomizeFiles is what the kustomization files of a project name. */
export interface KustomizeFiles {
  /**
   * kustomizations are the project-relative paths of the kustomization files
   * that were found, read or not.
   */
  kustomizations: ReadonlySet<string>;
  /**
   * patches are the project-relative paths of the files that a kustomization
   * file names as patches or components, sorted.
   */
  patches: string[];
  /** tooLarge are the kustomization files over the read cap, sorted. */
  tooLarge: string[];
  /** tooDeep are the kustomization files nested too deep, sorted. */
  tooDeep: string[];
}

// The top-level keys of a kustomization file whose entries name a file of the
// project: a string entry is a path, a mapping entry has a `path`. Kustomize
// names a folder in `components`, and a folder is no file of the project, so
// such an entry names nothing; the kustomization file inside that folder is
// read in its own right and names its patches. An entry that is a file of the
// project is left out, as the spec says (spec 19, ticket 25).
const listKeys: ReadonlySet<string> = new Set([
  "patches",
  "patchesStrategicMerge",
  "patchesJson6902",
  "components",
]);

/** isKustomizationFile says whether a project-relative path names one. */
export function isKustomizationFile(rel: string): boolean {
  const name = base(rel);
  return name === "kustomization.yaml" || name === "kustomization.yml";
}

/** Collector gathers what the kustomization files of one project name. */
class Collector {
  readonly #known: ReadonlySet<string>;
  readonly #root: string;
  readonly kustomizations = new Set<string>();
  readonly patches = new Set<string>();
  readonly tooLarge: string[] = [];
  readonly tooDeep: string[] = [];

  constructor(p: Project, known: ReadonlySet<string>) {
    this.#root = p.root;
    this.#known = known;
  }

  /** add reads one kustomization file. */
  add(rel: string): void {
    this.kustomizations.add(rel);
    let data: Uint8Array;
    try {
      data = readCapped(this.#root, rel, maxProjectFileBytes);
    } catch (err) {
      // A file that is not regular or cannot be read names nothing.
      if (err === errTooLarge) {
        this.tooLarge.push(rel);
      }
      return;
    }
    const { docs } = decodeYAMLDocuments(data);
    if (nodesTooDeep(docs)) {
      this.tooDeep.push(rel);
      return;
    }
    const folder = dir(rel);
    for (const doc of docs) {
      const top = doc.content[0];
      if (top?.kind !== yaml.MappingNode) {
        continue;
      }
      for (let i = 0; i + 1 < top.content.length; i += 2) {
        const key = top.content[i];
        const list = top.content[i + 1];
        if (
          key?.kind !== yaml.ScalarNode ||
          !listKeys.has(key.value) ||
          list?.kind !== yaml.SequenceNode
        ) {
          continue;
        }
        for (const entry of list.content) {
          this.#name(folder, entry);
        }
      }
    }
  }

  #name(folder: string, entry: yaml.Node): void {
    let ref: yaml.Node | undefined = entry;
    if (entry.kind === yaml.MappingNode) {
      ref = undefined;
      for (let i = 0; i + 1 < entry.content.length; i += 2) {
        const k = entry.content[i];
        if (k?.kind === yaml.ScalarNode && k.value === "path") {
          ref = entry.content[i + 1];
        }
      }
    }
    if (ref?.kind !== yaml.ScalarNode) {
      return;
    }
    const text = ref.value;
    if (text === "" || text.includes("\n") || isAbs(text)) {
      return;
    }
    const at = join(folder, text);
    if (at === ".." || at.startsWith("../")) {
      return;
    }
    if (this.#known.has(at)) {
      this.patches.add(at);
    }
  }

  result(): KustomizeFiles {
    return {
      kustomizations: this.kustomizations,
      patches: sortStrings([...this.patches]),
      tooLarge: sortStrings(this.tooLarge),
      tooDeep: sortStrings(this.tooDeep),
    };
  }
}

// found holds the answer for each Project, so that the applicability function
// and the run of the Check read the files once.
const found = new WeakMap<Project, KustomizeFiles>();

function kustomizationFiles(p: Project): string[] {
  return candidates(p)
    .filter((f) => f.class !== BuildOutput && isKustomizationFile(f.path))
    .map((f) => f.path);
}

function knownFiles(p: Project): Set<string> {
  return new Set(
    candidates(p)
      .filter((f) => f.class !== BuildOutput)
      .map((f) => f.path),
  );
}

/**
 * kustomizeReferences reads the kustomization files of the project, at the
 * first call for a Project, and returns what they name.
 */
export function kustomizeReferences(p: Project): KustomizeFiles {
  let r = found.get(p);
  if (r === undefined) {
    const c = new Collector(p, knownFiles(p));
    for (const rel of kustomizationFiles(p)) {
      c.add(rel);
    }
    r = c.result();
    found.set(p, r);
  }
  return r;
}

/**
 * scanKustomize reads the kustomization files in turns of the event loop, so
 * that an interrupt gets through while a big project is scanned, and keeps the
 * answer for the applicability functions.
 */
export async function scanKustomize(p: Project, turns: Turns): Promise<void> {
  if (found.has(p)) {
    return;
  }
  const c = new Collector(p, knownFiles(p));
  for (const rel of kustomizationFiles(p)) {
    await turns.next();
    c.add(rel);
  }
  found.set(p, c.result());
}

/** maxPatchesNamed is how many patches and components the Limitation names; the message counts the rest. */
export const maxPatchesNamed = 20;

/**
 * kustomizePatchesLimitation names the patches and components that were left
 * out, at most 20 of them, or returns nothing when there are none.
 */
export function kustomizePatchesLimitation(
  checkID: string,
  patches: readonly string[],
): Limitation[] {
  if (patches.length === 0) {
    return [];
  }
  return [
    {
      reason_code: reasonKustomizePatches,
      message: `${String(patches.length)} files that a kustomization file names as patches or components were not validated, because a patch is a partial resource and Kustomize completes it: ${cutList(patches.map(shownPath), maxPatchesNamed).join(", ")}`,
      check_id: checkID,
      path: null,
    },
  ];
}
