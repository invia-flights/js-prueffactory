// The package entry of the result set, as the Go package resultset was one
// import: `import * as resultset from "../resultset/resultset.ts"` gives
// resultset.finalize, resultset.validate, resultset.StatusCompleted and the
// record types. The modules beside it mirror the Go files.

export * from "./types.ts";
export * from "./zero.ts";
export { finalize } from "./finalize.ts";
