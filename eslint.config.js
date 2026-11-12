// @ts-check
import eslint from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import regexp from "eslint-plugin-regexp";
import tseslint from "typescript-eslint";

// The in-container helpers are plain scripts that run in the project's
// containers, on every Node major a project may run. They get the recommended
// rules and the regular-expression rules, in a block of their own at the end.
// The typescript-eslint rules and the type information are for the tool's own
// code, and `tsc` skips the helpers (they carry no type comments).
const helpers = "internal/checks/js/**";
const exceptHelpers = (/** @type {import("eslint").Linter.Config[]} */ cs) =>
  cs.map((c) => ({ ...c, ignores: [...(c.ignores ?? []), helpers] }));

// The language level of the helpers is the syntax of the oldest Node major
// that a project may run: 22 today (ES2024), 18 when End-of-life Node majors
// land (ES2022). A helper that uses newer syntax fails to parse, so the lint
// fails it.
const helperEcmaVersion = 2024;

export default defineConfig(
  // Test projects are not the tool's own code.
  // Agent worktrees under .claude/ are other checkouts of this repository.
  // .scratch/ is the git-ignored tracker and notes folder.
  // toolset-install/ holds the packages of `npm run test:toolset`.
  globalIgnores([
    ".claude/",
    ".scratch/",
    "**/testdata/",
    "internal/toolset/npm/",
    "toolset-install/",
  ]),
  eslint.configs.recommended,
  // Includes no-floating-promises and no-misused-promises.
  ...exceptHelpers(tseslint.configs.strictTypeChecked),
  ...exceptHelpers(tseslint.configs.stylisticTypeChecked),
  {
    ignores: [helpers],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // tsc checks names, in the JavaScript files too (checkJs).
      "no-undef": "off",
      // node:test's test() and describe() return promises the runner awaits.
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          allowForKnownSafeCalls: [
            {
              from: "package",
              package: "node:test",
              name: ["describe", "it", "suite", "test"],
            },
          ],
        },
      ],
    },
  },
  // Regular expressions run over untrusted project text, so one that can
  // backtrack badly is a way to hang the tool. Go's RE2 has no such pattern;
  // V8's engine does. A hit is fixed, or silenced on its line with the reason.
  {
    plugins: { regexp },
    rules: {
      "regexp/no-super-linear-backtracking": "error",
      "regexp/no-super-linear-move": "error",
    },
  },
  // The helpers: CommonJS scripts at the language level of the oldest project
  // Node major. `no-undef` is on here (tsc does not check them), so the
  // globals of Node that they use are listed.
  {
    files: [helpers],
    languageOptions: {
      ecmaVersion: helperEcmaVersion,
      sourceType: "commonjs",
      globals: {
        Buffer: "readonly",
        console: "readonly",
        process: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setImmediate: "readonly",
        URL: "readonly",
        TextDecoder: "readonly",
        AbortController: "readonly",
        fetch: "readonly",
      },
    },
  },
  // typed-lint-rules.js is not a script of its own: the Check pastes it into
  // the ESLint config module it generates, which uses its function.
  {
    files: ["internal/checks/js/typed-lint-rules.js"],
    languageOptions: { sourceType: "script" },
  },
);
