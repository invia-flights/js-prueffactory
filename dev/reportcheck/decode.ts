// decodeSet reads a report.json back into a result set the way the Go command
// did with json.Unmarshal into resultset.Set: integers must be integer
// literals within int64, floats must be finite, times are read with
// time.Parse(time.RFC3339), a repeated key merges into what is there, and
// the first problem is Go's error text.
import type { Shape } from "../../internal/gocompat/json.ts";
import {
  GoSlice,
  type Schema,
  unmarshal,
  UnmarshalTypeError,
} from "../../internal/gocompat/unmarshal.ts";
import { ReportShape, type Set } from "../../internal/resultset/types.ts";
import { floatPaths } from "../../internal/schema/float_fields.ts";
import type { JSONObject } from "../../internal/schema/schema_paths.ts";

// The number fields of the Report that Go declares int64, by their path of
// JSON names; every other number field is an int unless the schema says it
// may have a fraction (floatPaths): the schema is the one list of floats.
const int64Fields = new globalThis.Set([
  "run.duration_ms",
  "run.budget_seconds",
  "run.docker.memory_bytes",
  "contexts.limits.memory_mb",
  "checks.duration_ms",
  "test_cases.attempts.duration_ms",
  "artifacts.size",
]);

function schemaOf(
  shape: Shape,
  path: string,
  floats: ReadonlySet<string>,
): Schema {
  switch (shape.kind) {
    case "string":
      return { kind: "string" };
    case "bool":
      return { kind: "bool" };
    case "time":
      return { kind: "time" };
    case "number":
      if (floats.has(path)) return { kind: "float64" };
      return int64Fields.has(path)
        ? { kind: "int", type: "int64" }
        : { kind: "int" };
    case "nullable":
      return { kind: "pointer", elem: schemaOf(shape.of, path, floats) };
    case "array":
      return {
        kind: "slice",
        type: "[]",
        elem: schemaOf(shape.of, path, floats),
      };
    case "map":
      return {
        kind: "map",
        type: "map",
        elem: schemaOf(shape.of, path, floats),
      };
    case "object":
      return {
        kind: "struct",
        type: "struct",
        fields: shape.fields.map((f) => ({
          name: f.key,
          schema: schemaOf(
            f.shape,
            path === "" ? f.key : `${path}.${f.key}`,
            floats,
          ),
        })),
      };
  }
}

let builtSchema: Schema | undefined;

// value turns a decoded Go value into the result set's TypeScript form: int
// fields become numbers, nil and empty slices arrays.
function value(schema: Schema, v: unknown): unknown {
  switch (schema.kind) {
    case "int":
      return Number(v);
    case "pointer":
      return v === null ? null : value(schema.elem, v);
    case "slice":
      return v === null
        ? []
        : (v as GoSlice).items().map((x) => value(schema.elem, x));
    case "map": {
      const out: Record<string, unknown> = {};
      for (const [k, x] of v as Map<string, unknown>) {
        out[k] = value(schema.elem, x);
      }
      return out;
    }
    case "struct": {
      const rec = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const f of schema.fields) out[f.name] = value(f.schema, rec[f.name]);
      return out;
    }
    default:
      return v;
  }
}

/**
 * decodeSet decodes report.json; it throws an Error with Go's text. The
 * number fields with a fraction are the ones the schema document says, the
 * schema of this build unless a test hands another.
 */
export function decodeSet(data: Uint8Array, schemaDoc?: JSONObject): Set {
  let setSchema: Schema;
  if (schemaDoc === undefined) {
    builtSchema ??= schemaOf(ReportShape, "", floatPaths());
    setSchema = builtSchema;
  } else {
    setSchema = schemaOf(ReportShape, "", floatPaths(schemaDoc));
  }
  let decoded: unknown;
  try {
    decoded = unmarshal(data, setSchema);
  } catch (err) {
    if (err instanceof UnmarshalTypeError && err.field !== "") {
      throw new Error(
        `json: cannot unmarshal ${err.value} into Go struct field Set.${err.field} of type ${err.type}`,
        { cause: err },
      );
    }
    throw err;
  }
  const set = value(setSchema, decoded) as Set;
  for (const a of set.artifacts) {
    a.content = null;
  }
  return set;
}
