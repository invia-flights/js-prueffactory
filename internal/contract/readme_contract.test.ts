// The contract test (spec 22, ticket 21, findings R8 and M8): one fast test
// that fails when the README's tables and the code disagree. It reads the
// tables by their header rows (readme_tables.testutil.ts), so a reworded
// sentence does not break it and a missing row does, and it compares
//
//   - the Check table with the implemented Checks of the Catalog, and the Gate
//     column with the Catalog's `canFireGates`;
//   - the tables of status, Outcome, severity, confidence, test case outcome,
//     File class and the other closed vocabularies with the schema's enums and
//     the exported value lists;
//   - the reason code table with the one list;
//   - the exit code table with the exit code mapping;
//   - the time limit table with the constants;
//   - the flag table with the option parser and the help text;
//   - the `report.json` field table with the schema's top-level properties;
//   - the layout with the folders of the tool's sources;
//
// and keeps the smaller comparisons of earlier tickets: the report.md sections
// (ticket 09), the Checks that run the install first (ticket 13), the
// extensions of the lint rows (ticket 19), the marked fields (ticket 06) and
// the help text's lines (ticket 14).
//
// Each comparison is run on the README and on README texts that were changed
// on purpose: a difference of the kind the comparison exists for must fail it
// and name the difference, and a reworded sentence in a cell it does not read
// or a reordered table must not.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call, project, runMain } from "../cli/cli.testutil.ts";
import { noDockerEnv } from "../cli/listchecks.testutil.ts";
import {
  checkRow,
  comparisons,
  layoutBlock,
  layoutFolders,
  lintExtensions,
  readmeText,
} from "./readme_contract.testutil.ts";
import {
  listedValues,
  plain,
  tablesOf,
  tableUnder,
} from "./readme_tables.testutil.ts";

const readme = readmeText();
const help = (await runMain(["help"])).stdout.toString();

describe("the README agrees with the code", () => {
  for (const [name, compare] of Object.entries(comparisons)) {
    test(name, () => {
      assert.deepEqual(compare(readme, help), []);
    });
  }

  test("the Gate column and the can_fire_gates that list-checks shows", async (t) => {
    const r = await call(
      noDockerEnv(t),
      "list-checks",
      project(t),
      "--format",
      "json",
    );
    assert.equal(r.code, 0, r.stderr);
    const listed = (
      JSON.parse(r.stdout) as {
        checks: { id: string; status: string; can_fire_gates: boolean }[];
      }
    ).checks.filter((c) => c.status === "implemented");
    assert.ok(listed.length > 30);
    for (const c of listed) {
      const gate = plain(checkRow(readme, c.id)?.[3] ?? "");
      assert.equal(
        gate !== "no",
        c.can_fire_gates,
        `${c.id}: the README says ${JSON.stringify(gate)}`,
      );
    }
  });

  test("the extensions of the lint rows", (t) => {
    assert.deepEqual(lintExtensions(readme, t), []);
  });
});

// change replaces text of the README and fails when the text is not there, so
// that a reworded README cannot turn a mutation into a no-op.
function change(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `the README no longer has ${from}`);
  return text.replace(from, to);
}

// lines edits the README line by line: `edit` gets the line that starts with
// `prefix` and returns its replacement, or null to remove it.
function editLine(
  text: string,
  prefix: string,
  edit: (line: string) => string | null,
): string {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.startsWith(prefix));
  assert.ok(i >= 0, `the README has no line that starts with ${prefix}`);
  const next = edit(lines[i] ?? "");
  if (next === null) {
    lines.splice(i, 1);
  } else {
    lines[i] = next;
  }
  return lines.join("\n");
}

// reordered turns the rows of the table under the heading upside down; the
// table is the first one, or the first whose header line starts with `header`.
function reordered(text: string, heading: string, header = "|"): string {
  const lines = text.split("\n");
  const h = lines.findIndex((l) => /^#+ /.test(l) && l.endsWith(` ${heading}`));
  assert.ok(h >= 0, `the README has no heading ${heading}`);
  const i = lines.findIndex((l, n) => n > h && l.startsWith(header));
  assert.ok(i >= 0, `no table under ${heading}`);
  let end = i + 2;
  while ((lines[end] ?? "").startsWith("|")) {
    end++;
  }
  const rows = lines.slice(i + 2, end).reverse();
  lines.splice(i + 2, rows.length, ...rows);
  return lines.join("\n");
}

describe("each comparison fails for the difference it exists for", () => {
  const failures: [string, string, string, (r: string) => string][] = [
    [
      "a Check row removed",
      "the Check table",
      "package.install-scripts",
      (r) => editLine(r, "| `package.install-scripts` |", () => null),
    ],
    [
      "a Check row for a Check that is not in the Catalog",
      "the Check table",
      "made-up.check",
      (r) =>
        editLine(
          r,
          "| `package.install-scripts` |",
          (l) => `${l}\n| \`made-up.check\` | Nothing | native | no |`,
        ),
    ],
    [
      "a Gate cell that says no for a Check that can set a Gate",
      "the Check table",
      "syntax.parse",
      (r) =>
        editLine(r, "| `syntax.parse` |", (l) =>
          l.replace(/\| yes \|$/, "| no |"),
        ),
    ],
    [
      "a Gate cell that says something for a Check that cannot",
      "the Check table",
      "tests.coverage",
      (r) =>
        editLine(r, "| `tests.coverage` |", (l) =>
          l.replace(/\| no \|$/, "| a failing test |"),
        ),
    ],
    [
      "an enum value removed from a table",
      "the vocabularies",
      "observations_only",
      (r) =>
        change(
          r,
          "`observations_only` (completed, with Findings but no Gate), ",
          "",
        ),
    ],
    [
      "an enum value added to a table",
      "the vocabularies",
      "made_up_class",
      (r) =>
        change(
          r,
          "`source`, `test_code`,",
          "`made_up_class`, `source`, `test_code`,",
        ),
    ],
    [
      "a row of the vocabulary table removed",
      "the vocabularies",
      "Location role",
      (r) => editLine(r, "| Location role |", () => null),
    ],
    [
      "a reason code row removed",
      "the reason codes",
      "yarn_not_supported",
      (r) => editLine(r, "| `yarn_not_supported` |", () => null),
    ],
    [
      "a reason code row for a code that is not on the list",
      "the reason codes",
      "made_up_code",
      (r) =>
        editLine(
          r,
          "| `yarn_not_supported` |",
          (l) => `${l}\n| \`made_up_code\` | Nothing. |`,
        ),
    ],
    [
      "the sentence of a reason code changed",
      "the reason codes",
      "yarn_not_supported",
      (r) =>
        editLine(
          r,
          "| `yarn_not_supported` |",
          () => "| `yarn_not_supported` | Yarn. |",
        ),
    ],
    [
      "an exit code changed",
      "the exit codes",
      "130",
      (r) => change(r, "| 130 | Interrupted", "| 129 | Interrupted"),
    ],
    [
      "the precedence of exit codes changed",
      "the exit codes",
      "wins over",
      (r) =>
        change(
          r,
          "3 wins over 1, 1 over 2, and 2 over 0",
          "3 wins over 1, 2 over 1, and 2 over 0",
        ),
    ],
    [
      "a time limit changed",
      "the time limits",
      "toolsetStepMs",
      (r) => change(r, "| 20 minutes each |", "| 25 minutes each |"),
    ],
    [
      "a size limit changed",
      "the time limits",
      "maxRangeBytes",
      (r) =>
        editLine(r, "| A dependency range that `package.manifest`", (l) =>
          l.replace(/\| 256 bytes \|$/, "| 512 bytes |"),
        ),
    ],
    [
      "a row of the limit table that names no constant",
      "the time limits",
      "names no constant",
      (r) =>
        editLine(
          r,
          "| Registry data ",
          (l) => `${l}\n| A made-up limit | 3 seconds |`,
        ),
    ],
    [
      "a flag removed",
      "the flags",
      "--fast",
      (r) => editLine(r, "| `--fast` |", () => null),
    ],
    [
      "a default of a flag changed",
      "the flags",
      "--only",
      (r) =>
        editLine(r, "| `--only <checks>` |", (l) =>
          l.replace("| every Check |", "| no Check |"),
        ),
    ],
    [
      "a field row removed",
      "the report.json fields",
      "limitations",
      (r) => editLine(r, "| `limitations` |", () => null),
    ],
    [
      "a field row for a field the schema lacks",
      "the report.json fields",
      "made_up_field",
      (r) =>
        editLine(
          r,
          "| `limitations` |",
          (l) => `${l}\n| \`made_up_field\` | Nothing |`,
        ),
    ],
    [
      "a folder removed from the layout",
      "the layout",
      "internal/cli/",
      (r) => editLine(r, "  cli/ ", () => null),
    ],
    [
      "a folder of the layout that does not exist",
      "the layout",
      "internal/made-up/",
      (r) => editLine(r, "  cli/ ", (l) => `  made-up/      nothing\n${l}`),
    ],
    [
      "a marked field removed",
      "the marked fields",
      "findings.expected",
      (r) => change(r, "`findings.expected`, ", ""),
    ],
    [
      "a section of report.md removed",
      "the report.md sections",
      "report.md sections",
      (r) => editLine(r, "7. `Measurements`", () => null),
    ],
    [
      "a Check removed from the list of Checks that run the install first",
      "the prerequisites",
      "tests.smells",
      (r) => change(r, "`tests.smells`, ", ""),
    ],
    [
      "a row removed from the table of File classes that each Check leaves out",
      "the File classes each Check leaves out",
      "quality.size",
      (r) => editLine(r, "| `quality.size` | none |", () => null),
    ],
    [
      "a File class that the table in the code does not leave out",
      "the File classes each Check leaves out",
      "the README has documentation",
      (r) =>
        change(
          r,
          "| `syntax.parse` | `build_output` |",
          "| `syntax.parse` | `build_output`, `documentation` |",
        ),
    ],
    [
      "a File class that the README does not list for a Check",
      "the File classes each Check leaves out",
      "has build_output, the README does not",
      (r) =>
        change(
          r,
          "| `schema.compile` | `build_output` |",
          "| `schema.compile` | none |",
        ),
    ],
    [
      "a File class row for a Check that is not in the Catalog",
      "the File classes each Check leaves out",
      "made-up.check",
      (r) =>
        change(
          r,
          "| `quality.size` | none |",
          "| `quality.size` | none |\n| `made-up.check` | none |",
        ),
    ],
  ];

  for (const [what, name, mention, mutate] of failures) {
    test(what, () => {
      const compare = comparisons[name];
      assert.ok(compare, `no comparison called ${name}`);
      assert.deepEqual(compare(readme, help), []);
      const problems = compare(mutate(readme), help);
      assert.ok(problems.length > 0, "the comparison found no difference");
      assert.ok(
        problems.some((p) => p.includes(mention)),
        `no difference mentions ${mention}: ${problems.join(" / ")}`,
      );
    });
  }

  test("an extension removed from a lint row", (t) => {
    const mutated = editLine(readme, "| `lint.correctness` |", (l) =>
      l.replace("`.cjs`", "`.js`"),
    );
    const problems = lintExtensions(mutated, t);
    assert.ok(problems.length > 0);
  });

  test("a flag line missing from the help text", () => {
    const shortHelp = help.replace("  --fast: all; default: off\n", "");
    assert.notEqual(shortHelp, help);
    const problems = comparisons["the flags"]?.(readme, shortHelp) ?? [];
    assert.ok(problems.some((p) => p.includes("--fast")));
  });

  test("an exit code missing from the help text", () => {
    const shortHelp = help.replace("; 130 interrupted.", ".");
    assert.notEqual(shortHelp, help);
    const problems = comparisons["the exit codes"]?.(readme, shortHelp) ?? [];
    assert.ok(problems.some((p) => p.includes("130")));
  });

  test("a folder of the sources that the layout does not name", () => {
    const problems = layoutBlock(readme, ["internal/made-up-folder/"]);
    assert.deepEqual(problems, [
      "Layout: the folder internal/made-up-folder/ is not in the README's layout",
    ]);
  });
});

describe("a change that is no difference leaves each comparison quiet", () => {
  const quiet: [string, string, (r: string) => string][] = [
    [
      "a reworded What it finds cell",
      "the Check table",
      (r) =>
        change(
          r,
          "Dependencies with install scripts",
          "Dependencies that run install scripts",
        ),
    ],
    [
      "a reworded Gate cell that still allows Gates",
      "the Check table",
      (r) => change(r, "| failure caused by the project |", "| a failure |"),
    ],
    [
      "the Check table upside down",
      "the Check table",
      (r) => reordered(r, "What gets checked"),
    ],
    [
      "the table of File classes that each Check leaves out upside down",
      "the File classes each Check leaves out",
      (r) => reordered(r, "What gets checked", "| Check | Leaves out |"),
    ],
    [
      "the reason code table upside down",
      "the reason codes",
      (r) => reordered(r, "Reason codes"),
    ],
    [
      "the exit code table upside down",
      "the exit codes",
      (r) => reordered(r, "Exit codes"),
    ],
    [
      "the vocabulary table upside down",
      "the vocabularies",
      (r) => reordered(r, "Status, Outcome and severity"),
    ],
    [
      "the values of a row in another order",
      "the vocabularies",
      (r) =>
        change(
          r,
          "`primary` (the place the Finding is about), `related` (another place that belongs to it)",
          "`related` (another place that belongs to it), `primary` (the place the Finding is about)",
        ),
    ],
    [
      "a reworded sentence after the values of a row",
      "the vocabularies",
      (r) =>
        change(
          r,
          "The `file_class` of a Suppression count;",
          "Which class a Suppression count has;",
        ),
    ],
    [
      "a reworded meaning of an exit code",
      "the exit codes",
      (r) =>
        change(
          r,
          "Every selected applicable Check completed and no Gate fired.",
          "All went well.",
        ),
    ],
    [
      "a reworded name of a limit",
      "the time limits",
      (r) => change(r, "Install per package", "Install for every package"),
    ],
    [
      "the limit table upside down",
      "the time limits",
      (r) => reordered(r, "Time limits and resources"),
    ],
    [
      "a reworded meaning of a flag",
      "the flags",
      (r) =>
        change(
          r,
          "Check IDs or family names, comma-separated, repeatable.",
          "Which Checks to run.",
        ),
    ],
    [
      "the flag table upside down",
      "the flags",
      (r) => reordered(r, "Commands and flags", "| Flag |"),
    ],
    [
      "a reworded content cell of the field table",
      "the report.json fields",
      (r) =>
        change(
          r,
          "Format ID, schema version, tool version, `vcs_revision` and `vcs_dirty`",
          "What produced the file",
        ),
    ],
    [
      "the field table upside down",
      "the report.json fields",
      (r) => reordered(r, "report.json"),
    ],
    [
      "the layout with another description of a folder",
      "the layout",
      (r) =>
        change(
          r,
          "command front end: flags, output folder, exit code (test seam A)",
          "the front end",
        ),
    ],
    [
      "a reworded sentence outside every table",
      "the reason codes",
      (r) =>
        change(
          r,
          "The `reason_code` of an execution and of a Limitation is one of the codes below",
          "A reason code is one of the codes below",
        ),
    ],
  ];

  for (const [what, name, mutate] of quiet) {
    test(what, () => {
      const compare = comparisons[name];
      assert.ok(compare, `no comparison called ${name}`);
      const text = mutate(readme);
      assert.notEqual(text, readme, "the mutation changed nothing");
      assert.deepEqual(compare(text, help), []);
    });
  }
});

describe("the reader of Markdown tables", () => {
  const md = [
    "# Top",
    "",
    "## First",
    "",
    "| A | B |",
    "|---|:--:|",
    "| `x` | one \\| two |",
    "| y | |",
    "",
    "```",
    "| Not | A table |",
    "|---|---|",
    "| in | a fence |",
    "```",
    "",
    "## Second",
    "",
    "| A | B |",
    "| --- | --- |",
    "| z | 3 |",
  ].join("\n");

  test("reads a header, the rows, an escaped pipe and an empty cell", () => {
    const [first] = tablesOf(md);
    assert.deepEqual(first, {
      heading: "First",
      header: ["A", "B"],
      rows: [
        ["`x`", "one | two"],
        ["y", ""],
      ],
    });
  });

  test("skips what stands in a code fence", () => {
    assert.equal(tablesOf(md).length, 2);
  });

  test("finds a table by its heading and header, and fails on none", () => {
    assert.deepEqual(tableUnder(md, "Second", ["A", "B"]).rows, [["z", "3"]]);
    assert.throws(() => tableUnder(md, "Second", ["A", "C"]), /0 tables/);
    assert.throws(() => tableUnder(md, "Third", ["A", "B"]), /0 tables/);
  });

  test("fails on a row with another number of cells than the header", () => {
    assert.throws(
      () => tablesOf("## H\n\n| A | B |\n|---|---|\n| only |\n"),
      /has 1 cells, the header 2/,
    );
  });

  test("lists the values of a cell before its first full stop, without parentheses", () => {
    assert.deepEqual(
      listedValues(
        "`a` (like `no`), `b` for text, `c`. Then `d` follows, and `e`.",
      ),
      ["a", "b", "c"],
    );
  });

  test("finds the row of a Check by its ID", () => {
    assert.equal(checkRow(readme, "syntax.parse")?.[2], "`node --check`");
    assert.equal(checkRow(readme, "made-up.check"), undefined);
  });

  test("reads the layout's folders, with the parent of an indented line", () => {
    const folders = layoutFolders(readme);
    assert.ok(folders.includes("internal/checks/js/"));
    assert.ok(folders.includes("internal/runid/"));
    assert.ok(folders.includes("internal/progress/"));
    assert.ok(folders.includes("dev/pack/"));
    assert.ok(folders.includes("cmd/js-prueffactory/"));
  });
});
