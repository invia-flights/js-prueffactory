// What a Run's cleanup could not remove, and the lines that tell the user how
// to remove it by hand. Every name here is one the tool built itself
// (jspf-<run id>-<suffix>); the daemon's own words never go into these lines.

/** ResourceKind is what the cleanup removes: containers, networks and volumes. */
export type ResourceKind = "container" | "network" | "volume";

/** Leftover is one resource of the Run that its cleanup could not remove. */
export interface Leftover {
  readonly kind: ResourceKind;
  readonly name: string;
}

/**
 * Leftovers is the end state of the Run's last cleanup: the resources that
 * stayed and the kinds the cleanup could not even list, so that it does not
 * know what stayed.
 */
export interface Leftovers {
  readonly left: readonly Leftover[];
  readonly unlisted: readonly ResourceKind[];
}

/** noLeftovers is the state of a Run whose cleanup removed everything. */
export const noLeftovers: Leftovers = { left: [], unlisted: [] };

// How to remove one kind of resource by the Run's label, with the commands
// the cleanup itself uses. Containers go first: a container holds on to its
// network and its volumes.
const removal: Readonly<Record<ResourceKind, (filter: string) => string>> = {
  container: (f) =>
    `docker rm --force --volumes $(docker ps --all --quiet --filter ${f})`,
  network: (f) =>
    `docker network rm $(docker network ls --quiet --filter ${f})`,
  volume: (f) =>
    `docker volume rm --force $(docker volume ls --quiet --filter ${f})`,
};
const kinds: readonly ResourceKind[] = ["container", "network", "volume"];

/**
 * leftoverLines are the last lines of stderr when resources stay behind: the
 * list, and one line with the commands that remove everything that carries
 * the label of the Run (filter is the Driver's label filter). It is empty
 * when nothing stayed.
 */
export function leftoverLines(filter: string, state: Leftovers): string[] {
  if (state.left.length === 0 && state.unlisted.length === 0) {
    return [];
  }
  const lines = ["warning: Docker resources of this Run are left behind:"];
  for (const l of state.left) {
    lines.push(`  ${l.kind} ${l.name}`);
  }
  for (const k of state.unlisted) {
    lines.push(
      `  the ${k}s of this Run could not be listed; some of them may be left`,
    );
  }
  const present = kinds.filter(
    (k) => state.left.some((l) => l.kind === k) || state.unlisted.includes(k),
  );
  lines.push("remove everything with the Run's label with:");
  lines.push("  " + present.map((k) => removal[k](filter)).join("; "));
  return lines;
}
