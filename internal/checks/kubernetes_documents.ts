// What makes a parsed YAML document a Kubernetes manifest. The target index
// asks it once per file; the Checks that read manifests share the answer.
import * as yaml from "../yamlv3/yaml.ts";

/** isYAMLString says whether a node is a scalar that YAML reads as a string. */
export function isYAMLString(n: yaml.Node): boolean {
  return n.kind === yaml.ScalarNode && yaml.shortTagOf(n) === "!!str";
}

/**
 * hasKubernetesDocument says whether one of the documents has a top-level
 * string apiVersion and kind.
 */
export function hasKubernetesDocument(docs: readonly yaml.Node[]): boolean {
  for (const doc of docs) {
    const m = doc.content[0];
    if (m?.kind !== yaml.MappingNode) {
      continue;
    }
    let apiVersion = false;
    let kind = false;
    for (let i = 0; i + 1 < m.content.length; i += 2) {
      const key = m.content[i];
      const val = m.content[i + 1];
      if (
        key === undefined ||
        val === undefined ||
        key.kind !== yaml.ScalarNode ||
        !isYAMLString(val)
      ) {
        continue;
      }
      if (key.value === "apiVersion") {
        apiVersion = true;
      } else if (key.value === "kind") {
        kind = true;
      }
    }
    if (apiVersion && kind) {
      return true;
    }
  }
  return false;
}
