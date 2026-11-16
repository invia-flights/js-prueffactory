// Three rules about references that GitLab rejects and the schema cannot see
// (spec 19, ticket 26, finding P16): `needs` that names a hidden job, a job of
// a later stage or the job itself, `extends` that closes a ring, and
// `!reference` that names a job or a key that does not exist. Every rule is an
// error without a Gate, and a note in Test data. A job that may come from an
// include the Check could not read is not judged.
//
// Four rules of AGENTS.md hold here: no recursion on the depth of the project
// (the rings are found with an explicit stack), no quadratic work (every step
// reads a job or an entry once, and the stage of a job is worked out once), the
// loops give the event loop a turn, and a message names at most a few jobs of
// a ring.
import { TestData } from "../discovery/discovery.ts";
import { stringsOf } from "../gocompat/strings.ts";
import type { Value } from "../jsonschema/jsonschema.ts";
import type { Finding } from "../resultset/types.ts";
import type { CIFile, CIResolution } from "./gitlab_ci_includes.ts";
import {
  ciDefaultStages,
  jobNamesOf,
  pipelineShape,
  topOf,
} from "./gitlab_ci_shape.ts";
import { jsonPointerToken } from "./gitlab_ci_yaml.ts";
import type { Input } from "./input.ts";
import { gitlabFinding } from "./repository_gitlab_ci.ts";
import { shownName } from "./shown_text.ts";
import { Turns } from "./turns.ts";

const ruleGitlabInvalidNeeds = "gitlab-ci.invalid-needs";
const ruleGitlabCircularExtends = "gitlab-ci.circular-extends";
const ruleGitlabUnknownReference = "gitlab-ci.unknown-reference";

/** ringNamesShown is how many jobs of a ring a message names. */
export const ringNamesShown = 5;

const rejects = ", so GitLab rejects the pipeline.";
const testDataNote =
  ". Test data may be invalid on purpose, so this is only a note.";

/** Definition is one place where a job is defined: a job may be in several files. */
interface Definition {
  file: CIFile;
  job: Value;
}

/**
 * linkFindings finds the `needs`, `extends` and `!reference` that GitLab
 * rejects across the resolved files.
 */
export async function linkFindings(
  signal: AbortSignal,
  input: Input,
  res: CIResolution,
): Promise<Finding[]> {
  const turns = new Turns(signal);
  const defs = new Map<string, Definition[]>();
  const tops = new Map<string, Value[]>();
  for (const file of res.files) {
    for (const [name, value] of topOf(file.doc.value)) {
      await turns.next();
      let all = tops.get(name);
      if (all === undefined) tops.set(name, (all = []));
      all.push(value);
    }
    for (const name of jobNamesOf(topOf(file.doc.value))) {
      await turns.next();
      let all = defs.get(name);
      if (all === undefined) defs.set(name, (all = []));
      all.push({ file, job: topOf(file.doc.value).get(name) ?? null });
    }
  }
  const out: Finding[] = [];
  await needsFindings(turns, input, res, defs, out);
  await extendsFindings(turns, input, defs, out);
  await referenceUseFindings(turns, input, res, tops, out);
  return out;
}

function note(inTestData: boolean): string {
  return inTestData ? testDataNote : rejects;
}

// ---------------------------------------------------------------------------
// needs

/**
 * stageIndexOf works out the stage of every job once: the `stage` its
 * definitions agree on, or `test` when none sets one. It is undefined, so the
 * job is not judged, when the stage may come from somewhere the Check does not
 * look: an `extends`, an unresolved include, a variable, or definitions that
 * disagree.
 */
function stageIndexes(
  res: CIResolution,
  defs: Map<string, Definition[]>,
  order: readonly string[],
): (name: string) => number | undefined {
  const memo = new Map<string, number | undefined>();
  return (name) => {
    if (memo.has(name)) return memo.get(name);
    const stages = new Set<string>();
    let unknown = false;
    let extending = false;
    for (const d of defs.get(name) ?? []) {
      if (!(d.job instanceof Map)) continue;
      const stage = d.job.get("stage");
      if (typeof stage === "string") stages.add(stage);
      else if (stage !== undefined) unknown = true;
      if (d.job.has("extends")) extending = true;
    }
    let index: number | undefined;
    if (!unknown && stages.size === 1) {
      const only = [...stages][0] ?? "";
      index = only.includes("$") ? -1 : order.indexOf(only);
    } else if (!unknown && stages.size === 0 && !extending && !res.unresolved) {
      index = order.indexOf("test");
    }
    if (index === undefined || index < 0) index = undefined;
    memo.set(name, index);
    return index;
  };
}

async function needsFindings(
  turns: Turns,
  input: Input,
  res: CIResolution,
  defs: Map<string, Definition[]>,
  out: Finding[],
): Promise<void> {
  const { declared } = pipelineShape(res);
  // The order of the stages is known unless an include may declare them.
  const order =
    declared.length === 0 ? ciDefaultStages : [".pre", ...declared, ".post"];
  const orderKnown = !(res.unresolved && declared.length === 0);
  const stageOf = stageIndexes(res, defs, orderKnown ? order : []);
  for (const f of res.files) {
    const top = topOf(f.doc.value);
    const inTestData = f.class === TestData;
    for (const name of jobNamesOf(top)) {
      await turns.next();
      const job = top.get(name);
      // A hidden job is a template: GitLab judges its `needs` in the job that
      // extends it.
      if (!(job instanceof Map) || name.startsWith(".")) continue;
      const needs = job.get("needs");
      if (!Array.isArray(needs)) continue;
      for (let i = 0; i < needs.length; i++) {
        await turns.next();
        const n = needs[i];
        let target = "";
        if (typeof n === "string") {
          target = n;
        } else if (n instanceof Map) {
          const ref = n.get("job");
          // A need in another pipeline or project names a job of that one.
          if (
            typeof ref !== "string" ||
            n.has("pipeline") ||
            n.has("project")
          ) {
            continue;
          }
          target = ref;
        }
        if (target === "" || target.includes("$") || !defs.has(target)) {
          // A job no resolved file defines is the business of unknown-job.
          continue;
        }
        let why: string;
        if (target === name) {
          why = `names the job itself${note(inTestData)}`;
        } else if (target.startsWith(".")) {
          why = `names the hidden job ${shownName(target, "job name")}, which is a template and runs as no job${note(inTestData)}`;
        } else {
          const from = stageOf(name);
          const to = stageOf(target);
          if (from === undefined || to === undefined || to <= from) continue;
          why = `names the job ${shownName(target, "job name")}, which is in a later stage than the job itself${note(inTestData)}`;
        }
        const pointer = `/${jsonPointerToken(name)}/needs/${String(i)}`;
        const pos = f.doc.position(pointer);
        out.push(
          gitlabFinding(input, {
            rule: ruleGitlabInvalidNeeds,
            path: f.path,
            line: pos.line,
            column: pos.column,
            error: !inTestData,
            inTestData,
            title: "GitLab CI needs names a job it cannot need",
            key: pointer,
            message: `needs of ${shownName(name, "job name")} ${why}`,
            evidence: `needs of ${name} names ${target}`,
            evidenceSource: "job reference",
          }),
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// extends

async function extendsFindings(
  turns: Turns,
  input: Input,
  defs: Map<string, Definition[]>,
  out: Finding[],
): Promise<void> {
  // nodes are the jobs that have a mapping somewhere, in the order they are read.
  const order = new Map<string, number>();
  for (const [name, all] of defs) {
    if (all.some((d) => d.job instanceof Map)) order.set(name, order.size);
  }
  const edges = new Map<string, string[]>();
  const selfRing = new Set<string>();
  for (const [name, all] of defs) {
    await turns.next();
    if (!order.has(name)) continue;
    const to: string[] = [];
    for (const d of all) {
      if (!(d.job instanceof Map)) continue;
      for (const t of stringsOf(d.job.get("extends") ?? null)) {
        if (!order.has(t)) continue;
        to.push(t);
        if (t === name) selfRing.add(name);
      }
    }
    edges.set(name, to);
  }

  // Tarjan's components with an explicit stack: a chain of 10,000 jobs must
  // not need 10,000 frames.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const rings: string[][] = [];
  let counter = 0;
  const visit = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
  };
  for (const root of order.keys()) {
    if (index.has(root)) continue;
    visit(root);
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }];
    for (;;) {
      await turns.next();
      const top = work.at(-1);
      if (top === undefined) break;
      const to = edges.get(top.v) ?? [];
      const w = to[top.i];
      if (w !== undefined) {
        top.i++;
        if (!index.has(w)) {
          visit(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.v, Math.min(low.get(top.v) ?? 0, index.get(w) ?? 0));
        }
        continue;
      }
      work.pop();
      const parent = work.at(-1);
      if (parent !== undefined) {
        low.set(
          parent.v,
          Math.min(low.get(parent.v) ?? 0, low.get(top.v) ?? 0),
        );
      }
      if (low.get(top.v) === index.get(top.v)) {
        const ring: string[] = [];
        for (;;) {
          const w2 = stack.pop();
          if (w2 === undefined) break;
          onStack.delete(w2);
          ring.push(w2);
          if (w2 === top.v) break;
        }
        if (ring.length > 1 || selfRing.has(top.v)) rings.push(ring);
      }
    }
  }

  for (const ring of rings) {
    await turns.next();
    ring.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const first = ring[0];
    if (first === undefined) continue;
    const members = new Set(ring);
    // The Finding is at the first job of the ring and at its first entry
    // that stays in the ring.
    for (const d of defs.get(first) ?? []) {
      if (!(d.job instanceof Map)) continue;
      const v = d.job.get("extends") ?? null;
      const entries = Array.isArray(v) ? v : [v];
      const at = entries.findIndex(
        (e) => typeof e === "string" && members.has(e),
      );
      if (at < 0) continue;
      const inTestData = d.file.class === TestData;
      const base = `/${jsonPointerToken(first)}/extends`;
      const pointer = Array.isArray(v) ? `${base}/${String(at)}` : base;
      const pos = d.file.doc.position(pointer);
      const target = entries[at] as string;
      const shown = ring
        .slice(0, ringNamesShown)
        .map((n) => shownName(n, "job name"));
      const more =
        ring.length > ringNamesShown
          ? ` and ${String(ring.length - ringNamesShown)} more`
          : "";
      const what =
        ring.length === 1
          ? `${shown.join("")} extends itself`
          : `${shown.join(", ")}${more} extend each other in a ring`;
      out.push(
        gitlabFinding(input, {
          rule: ruleGitlabCircularExtends,
          path: d.file.path,
          line: pos.line,
          column: pos.column,
          error: !inTestData,
          inTestData,
          title: "GitLab CI extends is circular",
          key: pointer,
          message: `${what}${note(inTestData)}`,
          evidence: `extends of ${first} names ${target}`,
          evidenceSource: "job reference",
        }),
      );
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// !reference

/** hasPath says whether a value holds the keys one below the other. */
function hasPath(v: Value, keys: readonly string[]): boolean {
  let at: Value | undefined = v;
  for (const k of keys) {
    if (at instanceof Map) {
      at = at.get(k);
    } else if (Array.isArray(at) && /^(0|[1-9][0-9]*)$/.test(k)) {
      at = at[Number(k)];
    } else {
      return false;
    }
    if (at === undefined) return false;
  }
  return true;
}

async function referenceUseFindings(
  turns: Turns,
  input: Input,
  res: CIResolution,
  tops: Map<string, Value[]>,
  out: Finding[],
): Promise<void> {
  for (const f of res.files) {
    const inTestData = f.class === TestData;
    for (const ref of f.doc.references) {
      await turns.next();
      const [job, ...keys] = ref.path;
      if (job === undefined || ref.path.some((p) => p.includes("$"))) continue;
      const found = tops.get(job);
      let why: string;
      if (found === undefined) {
        // The include the Check could not read may define the job.
        if (res.unresolved) continue;
        why = `names the job ${shownName(job, "job name")}, which no resolved file defines`;
      } else if (!found.some((v) => hasPath(v, keys))) {
        // ... and may hold the key, because included files merge into the job.
        if (res.unresolved) continue;
        const path = keys.map((k) => shownName(k, "key name")).join("/");
        why = `names the key ${path} of ${shownName(job, "job name")}, which that job does not have`;
      } else {
        continue;
      }
      out.push(
        gitlabFinding(input, {
          rule: ruleGitlabUnknownReference,
          path: f.path,
          line: ref.pos.line,
          column: ref.pos.column,
          error: !inTestData,
          inTestData,
          title: "GitLab CI !reference names something that does not exist",
          key: `!reference@${String(ref.pos.line)}:${String(ref.pos.column)}`,
          message: `A !reference ${why}${note(inTestData)}`,
          evidence: `!reference [${ref.path.join(", ")}]`,
          evidenceSource: "job reference",
        }),
      );
    }
  }
}
