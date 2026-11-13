// What the rules about jobs and stages share: which top-level keys are jobs
// and which stages the pipeline has (Go: gitlab_ci_refs.go).
import { sortStrings, stringsOf } from "../gocompat/strings.ts";
import type { Value } from "../jsonschema/jsonschema.ts";
import type { CIResolution } from "./gitlab_ci_includes.ts";
import { appendAll } from "../gocompat/append.ts";

/** ciKeywords are the top-level keys that are not jobs. */
export const ciKeywords = new Set([
  "spec",
  "image",
  "services",
  "before_script",
  "after_script",
  "variables",
  "cache",
  "default",
  "stages",
  "include",
  "workflow",
  "$schema",
]);

/** ciDefaultStages are the stages of a pipeline that declares no `stages`. */
export const ciDefaultStages = [".pre", "build", "test", "deploy", ".post"];

/** topOf is the top level of a document, empty when it is no mapping. */
export function topOf(v: Value): Map<string, Value> {
  return v instanceof Map ? v : new Map<string, Value>();
}

/** PipelineShape is the jobs and stages of the files the Check resolved. */
export interface PipelineShape {
  /** jobs are the names of every top-level key that is no keyword, hidden jobs too. */
  jobs: Set<string>;
  /** declared are the stages of `stages`: the main file's, else the includes'. */
  declared: string[];
}

export function pipelineShape(res: CIResolution): PipelineShape {
  const jobs = new Set<string>();
  const declared: string[] = [];
  let mainDeclares = false;
  res.files.forEach((f, i) => {
    const top = topOf(f.doc.value);
    for (const key of top.keys()) {
      if (!ciKeywords.has(key)) jobs.add(key);
    }
    // The main file's stages replace the included ones.
    if (i === 0 || !mainDeclares) {
      appendAll(declared, stringsOf(top.get("stages") ?? null));
    }
    if (i === 0) {
      mainDeclares = declared.length > 0;
    }
  });
  return { jobs, declared };
}

/** jobNamesOf are the names of the jobs of one file's top level, sorted. */
export function jobNamesOf(top: Map<string, Value>): string[] {
  return sortStrings([...top.keys()].filter((k) => !ciKeywords.has(k)));
}
