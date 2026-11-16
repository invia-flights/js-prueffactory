"use strict";
// Embedded helper of the combined ESLint run. It generates a flat config for
// the rule groups it is given, runs the toolset's ESLint once over the listed
// files and prints one JSON document on stdout. The project's own ESLint
// configuration and its inline directives never take part: the run uses
// --no-config-lookup and --no-inline-config.
//
// Input:  { eslint, globals, tools, root,
//           groups: [{ id, core_problem, except, core_options, plugins: [name],
//                      rules: [{ name, options, measure }], test_only, source_only, settings }],
//           files: [{ path, source_type }], test_files: [path], source_files: [path], mocha }
//         eslint and globals are the folders of the toolset's packages, tools
//         is the folder that holds all of them (the plugins too), root is the
//         package folder in the Snapshot, and all file paths are relative to
//         root. A group's rules come on top of its core problem rules; their
//         names carry the plugin's prefix. core_options maps the name of a core
//         problem rule to its options, with the rule still a warning. A rule
//         with a measure is a measuring rule: its hits are not messages but
//         measures.
// Output: { version, exit_code, command, config, groups: { id: [rule] },
//           results: [{ path, messages: [{ rule_id, message, line, column,
//           end_line, end_column, fatal }] }], dropped_messages,
//           measures: [{ path, kind, line, column, value, name }],
//           measures_dropped, measures_unreadable, node_coverage }
//         node_coverage is { builtins, syntax }, the newest Node versions that
//         the data of eslint-plugin-n names (see pluginNodeCoverage), when a
//         group uses that plugin, and null otherwise
//
// Paths come from the project. They are given to ESLint after `--` and with a
// `./` prefix, so that a name such as "-x.js" never reads as an option, and the
// helper looks at each file again: only regular files below the size cap go in.
//
// Test code and Source code are told apart by a lookup in a set, never by a
// glob: ESLint matches every file against every pattern of a config object
// that has `files`, which costs seconds for thousands of files. The files of
// each class are linted by an ESLint run of their own, with a config that
// holds the rules of that class and has no `files` scope for them.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES = 20000;
const MAX_MEASURES = 100000;
// Stay far below the operating system's limit for the length of arguments.
const MAX_ARGV_BYTES = 900 * 1024;
const TIMEOUT_MS = 9 * 60 * 1000;

const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const eslintRequire = createRequire(path.join(input.eslint, "package.json"));
const version = eslintRequire("./package.json").version;
const { builtinRules } = eslintRequire("eslint/use-at-your-own-risk");
const globals = createRequire(path.join(input.globals, "package.json"))(
  "./index.js",
);

function sortedGlobals(set) {
  const out = {};
  for (const name of Object.keys(set).sort()) out[name] = set[name];
  return out;
}

// The plugins of the toolset that groups may use: the folder of the package and
// the file that holds the plugin object. Both are fixed by the pinned versions.
const PLUGINS = {
  mocha: { dir: "eslint-plugin-mocha", entry: "plugin.js" },
  n: { dir: "eslint-plugin-n", entry: "lib/index.js" },
  sonarjs: { dir: "eslint-plugin-sonarjs", entry: "cjs/plugin.js" },
};

// The newest Node versions that the data of eslint-plugin-n names. The plugin
// judges a feature against the version it was added in; a feature that came
// after the newest version in its data is unknown to it and never reported.
// The helper reads the version numbers out of the plugin's own data files, so
// that a new release of the plugin moves them without a change here.
//
// builtins is the version up to which every builtin data set of the plugin
// reaches: the Node modules, globals and import.meta (all `supported`
// versions below lib/unsupported-features) and the ES builtins (the `supported`
// versions of the es-builtins rule); the lower of the newest versions of these
// two parts, because a feature of the part that stops earlier is not known
// even when the other part knows later ones. syntax is the newest version
// in es-syntax.json, the data of the es-syntax rule. Each is "major.minor.patch"
// or "" when the data names none, which means the layout changed.
const VERSION_IN_DATA = /[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}/g;

function compareParts(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// newestVersion is the newest version, as [major, minor, patch], in the first
// group of every match of pick in the files, or null when there is none.
function newestVersion(files, pick) {
  let best = null;
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const found of text.matchAll(pick)) {
      for (const v of found[1].match(VERSION_IN_DATA) || []) {
        const parts = v.split(".").map(Number);
        if (best === null || compareParts(parts, best) > 0) best = parts;
      }
    }
  }
  return best;
}

function pluginNodeCoverage() {
  const lib = path.join(input.tools, PLUGINS.n.dir, "lib");
  const rulesDir = path.join(lib, "rules", "no-unsupported-features");
  const dataDir = path.join(lib, "unsupported-features");
  const moduleDir = path.join(dataDir, "node-builtins-modules");
  let modules = [];
  try {
    modules = fs
      .readdirSync(moduleDir)
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join(moduleDir, f));
  } catch {
    // Without the folder the node builtins have no newest version below.
  }
  const inArray = /\bsupported\s*:\s*\[([^\]]*)\]/g;
  const nodeBuiltins = newestVersion(
    [
      path.join(dataDir, "node-builtins.js"),
      path.join(dataDir, "node-globals.js"),
      path.join(dataDir, "node-import-meta.js"),
      ...modules,
    ],
    inArray,
  );
  const esBuiltins = newestVersion(
    [path.join(rulesDir, "es-builtins.js")],
    inArray,
  );
  const syntax = newestVersion(
    [path.join(rulesDir, "es-syntax.json")],
    /"(?:supported|strictMode)"\s*:\s*"([^"]*)"/g,
  );
  const text = (v) => (v === null ? "" : v.join("."));
  const builtins =
    nodeBuiltins === null || esBuiltins === null
      ? null
      : compareParts(nodeBuiltins, esBuiltins) < 0
        ? nodeBuiltins
        : esBuiltins;
  return { builtins: text(builtins), syntax: text(syntax) };
}

// The helper's own plugin, for what the toolset's plugins do not find. Its
// rule source goes into the generated config, so the function has no closure
// and uses only what ESLint gives it. The rule finds a focused test of
// node:test: a call of .only, and the option { only: true }, on what a file
// gets from "node:test" with import or with require, whatever the module
// format of the file is. eslint-plugin-mocha follows named imports of ES
// modules only.
const LOCAL_PLUGIN = "jspf";
const LOCAL_PLUGIN_VERSION = "1";
const noFocusedNodeTest = {
  meta: {
    type: "problem",
    schema: [],
    messages: { focused: "Unexpected focused node:test test." },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    // The members of node:test that take a test or a suite.
    const NAMES = new Set(["test", "it", "describe", "suite"]);

    function isNodeTest(node) {
      return !!node && node.type === "Literal" && node.value === "node:test";
    }

    // require("node:test"), import("node:test") and await import("node:test").
    function loadsNodeTest(node) {
      if (!node) return false;
      if (node.type === "AwaitExpression") node = node.argument;
      if (node.type === "ImportExpression") return isNodeTest(node.source);
      return (
        node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        node.arguments.length === 1 &&
        isNodeTest(node.arguments[0])
      );
    }

    function keyName(key, computed) {
      if (key.type === "Identifier" && !computed) return key.name;
      if (key.type === "Literal" && typeof key.value === "string")
        return key.value;
      return "";
    }

    function findVariable(identifier) {
      let scope = sourceCode.getScope(identifier);
      while (scope) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
        scope = scope.upper;
      }
      return null;
    }

    // true when the variable holds a function of node:test or its module.
    function fromNodeTest(variable) {
      if (variable.defs.length !== 1) return false;
      if (variable.references.some((r) => r.isWrite() && !r.init)) return false;
      const def = variable.defs[0];
      if (def.type === "ImportBinding") {
        if (!isNodeTest(def.parent.source)) return false;
        const spec = def.node;
        if (spec.type !== "ImportSpecifier") return true;
        const imported = keyName(spec.imported, false);
        return imported === "default" || NAMES.has(imported);
      }
      if (def.type !== "Variable" || !def.node.init) return false;
      const id = def.node.id;
      const init = def.node.init;
      if (id.type === "Identifier") {
        if (loadsNodeTest(init)) return true;
        return (
          init.type === "MemberExpression" &&
          NAMES.has(keyName(init.property, init.computed)) &&
          loadsNodeTest(init.object)
        );
      }
      if (id.type !== "ObjectPattern" || !loadsNodeTest(init)) return false;
      for (const p of id.properties) {
        if (p.type !== "Property") continue;
        const value =
          p.value.type === "AssignmentPattern" ? p.value.left : p.value;
        if (value.type === "Identifier" && value.name === variable.name)
          return NAMES.has(keyName(p.key, p.computed));
      }
      return false;
    }

    // true when the expression is a function of node:test, the module of
    // node:test or a member of it that takes a test or a suite.
    function isNodeTestFunction(expr) {
      if (expr.type === "Identifier") {
        const variable = findVariable(expr);
        return variable !== null && fromNodeTest(variable);
      }
      return (
        expr.type === "MemberExpression" &&
        NAMES.has(keyName(expr.property, expr.computed)) &&
        isNodeTestFunction(expr.object)
      );
    }

    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          keyName(callee.property, callee.computed) === "only" &&
          isNodeTestFunction(callee.object)
        ) {
          context.report({ node: callee.property, messageId: "focused" });
        }
        if (!isNodeTestFunction(callee)) return;
        for (const arg of node.arguments) {
          if (arg.type !== "ObjectExpression") continue;
          for (const p of arg.properties) {
            if (
              p.type === "Property" &&
              keyName(p.key, p.computed) === "only" &&
              p.value.type === "Literal" &&
              p.value.value === true
            )
              context.report({ node: p, messageId: "focused" });
          }
        }
      },
    };
  },
};

// The rule that makes `global` comments count. ESLint is run without inline
// configuration, so it does not read `/* global jQuery */`, and the declared
// name would get a no-undef hit. The rule reads the block comments `global` and
// `globals` of a file, in the way ESLint does (names separated by blanks or
// commas, each with an optional `:value`, a justification after `--`), and
// reports the declared names as one JSON list. The helper turns that report
// into the removal of the no-undef hits of those names and drops it. Disable
// comments are not read. A name set `off` is no declaration. Like the rule
// above it has no closure.
const DECLARED_GLOBALS_RULE = LOCAL_PLUGIN + "/declared-globals";
const declaredGlobals = {
  meta: {
    type: "problem",
    schema: [],
    messages: { declared: "{{names}}" },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== "Block") continue;
          const tokens = comment.value.trim().split(/[\s,]+/);
          if (tokens[0] !== "global" && tokens[0] !== "globals") continue;
          const items = [];
          let colonOpen = false;
          for (let i = 1; i < tokens.length; i++) {
            const token = tokens[i];
            // The justification: a token of dashes between blanks.
            if (token.length > 1 && token.replaceAll("-", "") === "") break;
            if (token === "") continue;
            if (items.length > 0 && (colonOpen || token[0] === ":")) {
              items[items.length - 1] += token;
            } else {
              items.push(token);
            }
            colonOpen = token.endsWith(":");
          }
          const names = [];
          for (const item of items) {
            const colon = item.indexOf(":");
            const name = colon < 0 ? item : item.slice(0, colon);
            const value = colon < 0 ? "readonly" : item.slice(colon + 1);
            if (name !== "" && value !== "off") names.push(name);
          }
          if (names.length > 0) {
            context.report({
              loc: comment.loc,
              messageId: "declared",
              data: { names: JSON.stringify(names) },
            });
          }
        }
      },
    };
  },
};

// The rules of each group. Core problem rules go into the base config object,
// and the explicit rules of a group get a config object of their own, so that
// a group's plugins, settings and files scope stay with it.
const groupRules = {};
const rules = {};
// scope is "test" or "source" for a group of one class, and "" for the others.
const groupConfigs = [];
const pluginVersions = {};
const measureKinds = {};
for (const group of input.groups) {
  let list = [];
  if (group.core_problem) {
    const except = new Set(group.except || []);
    for (const [name, rule] of builtinRules) {
      const meta = rule.meta || {};
      if (meta.type === "problem" && !meta.deprecated && !except.has(name))
        list.push(name);
    }
  }
  list = list.sort();
  const coreOptions = group.core_options || {};
  for (const name of list) rules[name] = ["warn", ...(coreOptions[name] || [])];

  const explicit = {};
  for (const rule of group.rules || []) {
    explicit[rule.name] = ["warn", ...(rule.options || [])];
    list.push(rule.name);
    if (rule.measure) measureKinds[rule.name] = rule.measure;
  }
  groupRules[group.id] = list.sort();
  for (const name of group.plugins || []) {
    if (name === LOCAL_PLUGIN) {
      pluginVersions[name] = LOCAL_PLUGIN_VERSION;
      continue;
    }
    const plugin = PLUGINS[name];
    if (!plugin) throw new Error("unknown plugin " + name);
    pluginVersions[name] = JSON.parse(
      fs.readFileSync(
        path.join(input.tools, plugin.dir, "package.json"),
        "utf8",
      ),
    ).version;
  }
  if (Object.keys(explicit).length > 0) {
    const config = { plugins: group.plugins || [], rules: explicit };
    if (group.settings && Object.keys(group.settings).length > 0)
      config.settings = group.settings;
    let scope = "";
    if (group.test_only) scope = "test";
    if (group.source_only) scope = "source";
    groupConfigs.push({ scope, config });
  }
}

const nodeGlobals = sortedGlobals(globals.node);
const mochaGlobals = sortedGlobals(globals.mocha);
const jsFile = input.files.find((f) => f.path.endsWith(".js"));
const jsSourceType = jsFile ? jsFile.source_type : "commonjs";

// flatConfigFor is the config of one class of files: "test", "source" or "other"
// (a file that is in neither list).
function flatConfigFor(cls) {
  const flatConfig = [
    {
      linterOptions: {
        noInlineConfig: true,
        reportUnusedDisableDirectives: "off",
      },
      languageOptions: { ecmaVersion: "latest", globals: nodeGlobals },
      plugins: [LOCAL_PLUGIN],
      rules: { ...rules, [DECLARED_GLOBALS_RULE]: "warn" },
    },
    { files: ["**/*.mjs"], languageOptions: { sourceType: "module" } },
    { files: ["**/*.cjs"], languageOptions: { sourceType: "commonjs" } },
    { files: ["**/*.js"], languageOptions: { sourceType: jsSourceType } },
  ];
  if (input.mocha && cls === "test") {
    flatConfig.push({ languageOptions: { globals: mochaGlobals } });
  }
  for (const g of groupConfigs) {
    if (g.scope === "" || g.scope === cls) flatConfig.push(g.config);
  }
  return flatConfig;
}

// The description of the config holds what decides the rules and globals, and
// nothing that is specific to the project. Its hash goes into the Benchmark
// fingerprint.
const description = {
  eslint: version,
  language: {
    ecma_version: "latest",
    source_types: {
      ".cjs": "commonjs",
      ".js": "package type",
      ".mjs": "module",
    },
  },
  linter_options: {
    no_inline_config: true,
    report_unused_disable_directives: "off",
  },
  globals: { node: nodeGlobals, mocha: mochaGlobals },
  groups: {},
};
for (const group of input.groups) {
  const entry = { severity: "warn", rules: groupRules[group.id] };
  const options = {};
  for (const [name, list] of Object.entries(group.core_options || {})) {
    if (list.length > 0 && groupRules[group.id].includes(name))
      options[name] = list;
  }
  for (const rule of group.rules || [])
    if ((rule.options || []).length > 0) options[rule.name] = rule.options;
  if (Object.keys(options).length > 0) entry.rule_options = options;
  if ((group.plugins || []).length > 0) {
    entry.plugins = {};
    for (const name of group.plugins)
      entry.plugins[name] = pluginVersions[name];
  }
  if (group.test_only) entry.test_only = true;
  if (group.source_only) entry.source_only = true;
  if (group.settings && Object.keys(group.settings).length > 0)
    entry.settings = group.settings;
  description.groups[group.id] = entry;
}

// The config is an ES module, because the plugins are loaded from their files.
// Plugin names in the generated objects are replaced by the plugin objects.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "eslint-"));
// The helper's own plugin is in every config, for its declared-globals rule.
const pluginNames = new Set(Object.keys(pluginVersions));
pluginNames.add(LOCAL_PLUGIN);
const pluginImports = [...pluginNames].map((name) => {
  if (name === LOCAL_PLUGIN) {
    return (
      "  " +
      JSON.stringify(name) +
      ": { rules: { 'no-focused-node-test': { meta: " +
      JSON.stringify(noFocusedNodeTest.meta) +
      ", " +
      noFocusedNodeTest.create.toString() +
      " }, 'declared-globals': { meta: " +
      JSON.stringify(declaredGlobals.meta) +
      ", " +
      declaredGlobals.create.toString() +
      " } } }"
    );
  }
  const url = pathToFileURL(
    path.join(input.tools, PLUGINS[name].dir, PLUGINS[name].entry),
  ).href;
  return (
    "  " + JSON.stringify(name) + ": await load(" + JSON.stringify(url) + ")"
  );
});
// writeConfig writes the config of a class and returns its path.
function writeConfig(cls) {
  const configFile = path.join(work, "eslint-" + cls + ".config.mjs");
  fs.writeFileSync(
    configFile,
    [
      "const load = async (url) => { const m = await import(url); return m.default ?? m; };",
      "const plugins = {",
      pluginImports.join(",\n"),
      "};",
      "const config = " + JSON.stringify(flatConfigFor(cls)) + ";",
      "for (const c of config) if (c.plugins) c.plugins = Object.fromEntries(c.plugins.map((n) => [n, plugins[n]]));",
      "export default config;",
      "",
    ].join("\n"),
  );
  return configFile;
}

const files = input.files.filter((f) => {
  try {
    const info = fs.lstatSync(path.join(input.root, f.path));
    return info.isFile() && info.size <= MAX_FILE_BYTES;
  } catch {
    return false;
  }
});

// The files of each class, found by a lookup in a set.
const testSet = new Set(input.test_files);
const sourceSet = new Set(input.source_files);
const byClass = { test: [], source: [], other: [] };
for (const f of files) {
  const cls = testSet.has(f.path)
    ? "test"
    : sourceSet.has(f.path)
      ? "source"
      : "other";
  byClass[cls].push(f);
}

// Batches keep the argument list short. A package whose files of a class fit
// one batch is one ESLint run for that class.
const batches = [];
for (const [cls, list] of Object.entries(byClass)) {
  let batch = [];
  let size = 0;
  for (const f of list) {
    const arg = "./" + f.path;
    if (batch.length > 0 && size + arg.length + 1 > MAX_ARGV_BYTES) {
      batches.push({ cls, args: batch });
      batch = [];
      size = 0;
    }
    batch.push(arg);
    size += arg.length + 1;
  }
  if (batch.length > 0) batches.push({ cls, args: batch });
}
const configFiles = {};
for (const { cls } of batches) {
  configFiles[cls] ??= writeConfig(cls);
}

// How each measuring rule says its value. The rules are pinned, and a message
// that does not match is counted, not guessed at. The value is read from the
// end of the message, anchored at the fixed tail that the rule prints for a
// limit of 0. What stands before the tail is the function's name, which the
// project chooses: it is never searched, and a name that looks like the tail
// sets nothing. Only the last TAIL_WINDOW characters are looked at, so a name
// of any length costs nothing.
const TAIL_WINDOW = 80;
const NAME_LIMIT = 80;
// The members that ESLint names itself and that are no functions, such as the
// initializer of a field. A function's name is always quoted in the message,
// so no name of the project can be one of these.
const MEMBERS = new Set(["Class field initializer", "Class static block"]);

// readTail matches the tail of a message and returns the number and the text
// before the tail, or null.
function readTail(text, tail) {
  const end = text.slice(-TAIL_WINDOW);
  const m = tail.exec(end);
  if (!m) return null;
  return {
    value: Number(m[1]),
    before: text.slice(0, text.length - end.length + m.index),
  };
}

function readFunction(text, tail) {
  const read = readTail(text, tail);
  if (!read) return null;
  // A member that does not branch is no function: it joins the values only
  // when its complexity is above 1.
  if (MEMBERS.has(read.before) && read.value <= 1) return { skip: true };
  return { value: read.value, name: read.before.slice(0, NAME_LIMIT) };
}

const MEASURE_READERS = {
  // "Function 'f' has a complexity of 7. Maximum allowed is 0."
  cyclomatic: (text) =>
    readFunction(
      text,
      / has a complexity of (\d{1,9})\. Maximum allowed is 0\.$/,
    ),
  // "Function 'f' has too many lines (4). Maximum allowed is 0."
  length: (text) =>
    readFunction(
      text,
      / has too many lines \((\d{1,9})\)\. Maximum allowed is 0\.$/,
    ),
  // "Refactor this function to reduce its Cognitive Complexity from 11 to the 0 allowed."
  cognitive: (text) => {
    const read = readTail(
      text,
      /Cognitive Complexity from (\d{1,9}) to the 0 allowed\.$/,
    );
    return read && { value: read.value, name: "" };
  },
};

// undefinedName is the name in "'x' is not defined.", the message of no-undef,
// and "" for any other text.
function undefinedName(text) {
  const tail = "' is not defined.";
  const message = String(text);
  if (!message.startsWith("'") || !message.endsWith(tail)) return "";
  return message.slice(1, message.length - tail.length);
}

const usesPluginN = input.groups.some((g) => (g.plugins || []).includes("n"));
const results = [];
const measures = [];
let measuresDropped = 0;
let measuresUnreadable = 0;
let dropped = 0;
let total = 0;
let exitCode = 0;
batches.forEach(({ cls, args }, i) => {
  const outFile = path.join(work, "out-" + i + ".json");
  const run = spawnSync(
    process.execPath,
    [
      path.join(input.eslint, "bin", "eslint.js"),
      "--no-config-lookup",
      "--no-inline-config",
      "--config",
      configFiles[cls],
      "--format",
      "json",
      "--output-file",
      outFile,
      "--",
      ...args,
    ],
    {
      cwd: input.root,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: TIMEOUT_MS,
      env: { ...process.env, NO_COLOR: "1" },
    },
  );
  if (run.error || run.status === null || run.status > 1) {
    const why =
      (run.error && run.error.message) ||
      run.stderr ||
      run.stdout ||
      "exit " + run.status;
    throw new Error("eslint failed: " + String(why).trim().slice(-800));
  }
  exitCode = Math.max(exitCode, run.status);
  for (const r of JSON.parse(fs.readFileSync(outFile, "utf8"))) {
    const messages = [];
    const relPath = path
      .relative(input.root, r.filePath)
      .split(path.sep)
      .join("/");
    // The names that a `global` comment of this file declares.
    const declared = new Set();
    for (const m of r.messages) {
      if (m.ruleId !== DECLARED_GLOBALS_RULE) continue;
      try {
        for (const name of JSON.parse(m.message)) declared.add(String(name));
      } catch {
        // The report is the rule's own; a message that is not its list names
        // nothing.
      }
    }
    for (const m of r.messages) {
      // The declaration report is no hit.
      if (m.ruleId === DECLARED_GLOBALS_RULE) continue;
      // A name that a `global` comment declares is defined.
      if (m.ruleId === "no-undef" && declared.has(undefinedName(m.message)))
        continue;
      // Messages without a rule that are not parse errors are notes about the
      // run itself, such as "this directive has no effect", and are no hits.
      if (!m.fatal && !m.ruleId) continue;
      // A hit of a measuring rule is a value, not a message.
      const kind = !m.fatal && measureKinds[m.ruleId];
      if (kind) {
        const read = MEASURE_READERS[kind](String(m.message));
        if (!read) {
          measuresUnreadable++;
        } else if (read.skip) {
          // Not a function: it gives no value.
        } else if (measures.length >= MAX_MEASURES) {
          measuresDropped++;
        } else {
          measures.push({
            path: relPath,
            kind,
            line: m.line || 0,
            column: m.column || 0,
            value: read.value,
            name: read.name,
          });
        }
        continue;
      }
      if (total >= MAX_MESSAGES) {
        dropped++;
        continue;
      }
      total++;
      messages.push({
        rule_id: m.ruleId || "",
        message: String(m.message),
        line: m.line || 0,
        column: m.column || 0,
        end_line: m.endLine || 0,
        end_column: m.endColumn || 0,
        fatal: m.fatal === true,
      });
    }
    if (messages.length > 0) {
      results.push({ path: relPath, messages });
    }
  }
});
results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
measures.sort((a, b) =>
  a.path < b.path
    ? -1
    : a.path > b.path
      ? 1
      : a.line - b.line || a.column - b.column || (a.kind < b.kind ? -1 : 1),
);

fs.rmSync(work, { recursive: true, force: true });
process.stdout.write(
  JSON.stringify({
    version,
    exit_code: exitCode,
    command: [
      "node",
      "eslint",
      "--no-config-lookup",
      "--no-inline-config",
      "--config",
      "eslint.config.mjs",
      "--format",
      "json",
      "--",
      files.length + " files",
    ],
    config: description,
    groups: groupRules,
    results,
    dropped_messages: dropped,
    measures,
    measures_dropped: measuresDropped,
    measures_unreadable: measuresUnreadable,
    node_coverage: usesPluginN ? pluginNodeCoverage() : null,
  }),
);
