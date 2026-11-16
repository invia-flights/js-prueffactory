import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { ErrHelp, FlagSet } from "./flag.ts";

// What Go's flag package does with a FlagSet that has a string, a bool and a
// list flag (see recordedFrom and the generator beside the file).
const oracle = JSON.parse(
  readFileSync(new URL("testdata/go-oracle-cli.json", import.meta.url), "utf8"),
) as {
  flag: {
    Args: string[];
    Err: string;
    Help: boolean;
    Format: string;
    Fast: boolean;
    Only: string[];
    Visited: string[];
    Rest: string[];
  }[];
};

describe("flag.FlagSet.Parse", () => {
  for (const c of oracle.flag) {
    test(JSON.stringify(c.Args), () => {
      const fs = new FlagSet();
      const format = fs.string("format", "def");
      const fast = fs.bool("fast", false);
      const only: string[] = [];
      fs.func("only", (v) => only.push(v));

      let err: unknown;
      try {
        fs.parse(c.Args);
      } catch (e) {
        err = e;
      }
      if (c.Help) {
        assert.equal(err, ErrHelp);
      } else if (c.Err !== "") {
        assert.ok(err instanceof Error && err !== ErrHelp);
        assert.equal(err.message, c.Err);
      } else {
        assert.equal(err, undefined);
        assert.deepEqual(fs.args(), c.Rest);
      }
      assert.equal(format.value, c.Format);
      assert.equal(fast.value, c.Fast);
      assert.deepEqual(only, c.Only);
      assert.deepEqual(
        ["fast", "format", "only"].filter((n) => fs.isSet(n)),
        c.Visited,
      );
    });
  }
});

describe("flag.FlagSet departures from Go", () => {
  test("a prefix replaces the single dash in the error texts", () => {
    const messageOf = (args: string[]): string => {
      const fs = new FlagSet({ prefix: "--" });
      fs.string("format", "");
      fs.bool("fast", false);
      try {
        fs.parse(args);
      } catch (e) {
        return e instanceof Error ? e.message : "";
      }
      return "";
    };
    assert.equal(
      messageOf(["-bogus"]),
      "flag provided but not defined: --bogus",
    );
    assert.equal(messageOf(["-format"]), "flag needs an argument: --format");
    assert.equal(
      messageOf(["-fast=x"]),
      'invalid boolean value "x" for --fast: parse error',
    );
  });

  test("given counts a flag over every call of parse", () => {
    const fs = new FlagSet();
    fs.string("format", "");
    fs.parse(["-format", "a", "path"]);
    fs.parse(["--format=b"]);
    assert.equal(fs.given("format"), 2);
    assert.equal(fs.given("other"), 0);
  });

  test("terminated tells a -- from the first non-flag", () => {
    const fs = new FlagSet();
    fs.bool("fast", false);
    fs.parse(["--fast", "--", "--fast"]);
    assert.equal(fs.terminated(), true);
    assert.deepEqual(fs.args(), ["--fast"]);
    fs.parse(["path", "--"]);
    assert.equal(fs.terminated(), false);
  });
});
