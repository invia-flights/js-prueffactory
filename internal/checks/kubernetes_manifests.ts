// The plain Kubernetes manifests of a project: the YAML files that
// repository.kubernetes validates as they are, next to what the Helm charts
// render.
import type { Project } from "../discovery/discovery.ts";
import { BuildOutput } from "../discovery/discovery.ts";
import { ext } from "../gocompat/path.ts";
import { sortStrings } from "../gocompat/strings.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { kustomizeReferences } from "./kustomize.ts";
import { decodeYAMLDocuments } from "./structured_parse.ts";
import { candidates } from "./repo_targets.ts";
import {
  chartSupportFile,
  type HelmChart,
  helmCharts,
  templatesPrefix,
} from "./repository_helm.ts";
import { targetIndex } from "./target_index.ts";

export { hasKubernetesDocument } from "./kubernetes_documents.ts";

/**
 * kubernetesManifests returns the project-relative paths of the plain
 * manifests in path order, and the YAML files it did not read because of
 * their size. A plain manifest is a `.yaml` or `.yml` file with at least one
 * document whose top level is a mapping with a string `apiVersion` and a
 * string `kind`. Files below a Helm chart's `templates/` folder are
 * templates, not manifests, and Test data, Build output and node_modules are
 * left out. A manifest that nests deeper than the depth guard allows is not
 * examined: it is not in the first answer, and its path is the third.
 */
export function kubernetesManifests(
  p: Project,
): [manifests: string[], tooLarge: string[], tooDeep: string[]] {
  const s = kubernetesSelection(p);
  return [s.manifests, s.tooLarge, s.tooDeep];
}

/** KubernetesSelection is what repository.kubernetes validates as it is, and what it left out. */
export interface KubernetesSelection {
  manifests: string[];
  tooLarge: string[];
  tooDeep: string[];
  /**
   * patches are the files that a kustomization file names as patches or
   * components and that would be plain manifests otherwise, sorted.
   */
  patches: string[];
}

/**
 * kubernetesSelection is kubernetesManifests with the patches it left out.
 * Files that cannot stand alone are no manifests: the patches and components
 * that a `kustomization` file names (kustomize.ts), the kustomization files
 * themselves, which are no resources, and a chart's own files
 * (chartSupportFile of repository_helm.ts). A kustomization file that is too
 * large or too deep is named with the files left out for those reasons.
 */
export function kubernetesSelection(p: Project): KubernetesSelection {
  const charts = helmCharts(p);
  const refs = kustomizeReferences(p);
  const patchSet = new Set(refs.patches);
  const support = chartSupportFile(charts);
  const leftOut = (rel: string): boolean =>
    patchSet.has(rel) || refs.kustomizations.has(rel) || support(rel);
  const manifests: string[] = [];
  const patches: string[] = [];
  const tooDeep: string[] = [];
  const tooLarge = visitKubernetesManifests(
    p,
    charts,
    (rel, _docs, deep) => {
      if (deep) {
        return;
      }
      if (patchSet.has(rel)) {
        patches.push(rel);
      } else if (!leftOut(rel)) {
        manifests.push(rel);
      }
    },
    tooDeep,
  );
  return {
    manifests: sortStrings(manifests),
    tooLarge: sortStrings(
      unique([...tooLarge.filter((r) => !leftOut(r)), ...refs.tooLarge]),
    ),
    tooDeep: sortStrings(
      unique([...tooDeep.filter((r) => !leftOut(r)), ...refs.tooDeep]),
    ),
    patches: sortStrings(patches),
  };
}

function unique(list: readonly string[]): string[] {
  return [...new Set(list)];
}

/**
 * visitKubernetesManifests calls visit with the path and the parsed
 * documents of each plain manifest that kubernetesManifests returns, so a
 * caller that reads the manifests parses each of them once. The documents are
 * the ones before the first that does not parse; deep says that one of them
 * nests deeper than the depth guard allows. charts are the project's Helm
 * charts. Every plain manifest that is that deep is added to tooDeep. It returns the YAML files left out because of their size, sorted.
 */
export function visitKubernetesManifests(
  p: Project,
  charts: readonly HelmChart[],
  visit: (rel: string, docs: yaml.Node[], deep: boolean) => void,
  tooDeep: string[] = [],
): string[] {
  const index = targetIndex(p);
  const templates = charts.map(templatesPrefix);
  const tooLarge: string[] = [];
  for (const f of candidates(p)) {
    if (f.class === BuildOutput) {
      continue;
    }
    const e = ext(f.path);
    if (e !== ".yaml" && e !== ".yml") {
      continue;
    }
    if (templates.some((prefix) => f.path.startsWith(prefix))) {
      continue;
    }
    const facts = index.file(f.path);
    if (facts.kind === "too_large") {
      tooLarge.push(f.path);
      continue;
    }
    if (facts.kind === "read" && facts.manifest) {
      if (facts.tooDeep) {
        tooDeep.push(f.path);
      }
      visit(f.path, index.manifestDocs(f.path), facts.tooDeep);
    }
  }
  return sortStrings(tooLarge);
}

/**
 * yamlDocuments returns the documents of a YAML stream up to the first that
 * does not parse. Such a document is YAML that artifacts.structured reports;
 * what came before still counts. Decoding into nodes never expands aliases,
 * so a file full of them costs no more than its size.
 */
export function yamlDocuments(data: Uint8Array): yaml.Node[] {
  return decodeYAMLDocuments(data).docs;
}
