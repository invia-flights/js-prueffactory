import assert from "node:assert/strict";
import { test } from "node:test";

import { configFileRisk, safeKeyReasons, safeSections } from "./config.ts";

// One line of configuration for each key of the allowlist. A key added to
// `safeKeyReasons` without a line here fails the first test below.
const keyCases: Record<string, string> = {
  "core.repositoryformatversion": "[core]\n\trepositoryformatversion = 0\n",
  "core.filemode": "[core]\n\tfilemode = true\n",
  "core.bare": "[core]\n\tbare = false\n",
  "core.logallrefupdates": "[core]\n\tlogallrefupdates = true\n",
  "core.ignorecase": "[core]\n\tignorecase = true\n",
  "core.precomposeunicode": "[core]\n\tprecomposeunicode = true\n",
  "core.symlinks": "[core]\n\tsymlinks = true\n",
  "core.autocrlf": "[core]\n\tautocrlf = input\n",
  "core.eol": "[core]\n\teol = lf\n",
  "core.safecrlf": "[core]\n\tsafecrlf = warn\n",
  "core.sparsecheckout": "[core]\n\tsparseCheckout = true\n",
  "core.sparsecheckoutcone": "[core]\n\tsparseCheckoutCone = true\n",
  "core.untrackedcache": "[core]\n\tuntrackedCache = true\n",
  "core.hookspath": "[core]\n\thooksPath = .husky/_\n",
  "user.name": "[user]\n\tname = Test\n",
  "user.email": "[user]\n\temail = t@example.invalid\n",
  "submodule.active": "[submodule]\n\tactive = .\n",
  "submodule.*.url":
    '[submodule "lib"]\n\turl = https://example.invalid/lib.git\n',
  "submodule.*.active": '[submodule "lib"]\n\tactive = true\n',
  "remote.*.url": '[remote "origin"]\n\turl = https://example.invalid/x.git\n',
  "remote.*.fetch":
    '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
  "remote.*.push": '[remote "origin"]\n\tpush = refs/heads/main\n',
  "remote.*.pushurl":
    '[remote "origin"]\n\tpushurl = https://example.invalid/x.git\n',
  "branch.*.remote": '[branch "main"]\n\tremote = origin\n',
  "branch.*.merge": '[branch "main"]\n\tmerge = refs/heads/main\n',
  "branch.*.rebase": '[branch "main"]\n\trebase = true\n',
  "pull.rebase": "[pull]\n\trebase = true\n",
  "pull.ff": "[pull]\n\tff = only\n",
  "push.default": "[push]\n\tdefault = current\n",
  "push.autosetupremote": "[push]\n\tautoSetupRemote = true\n",
  "fetch.prune": "[fetch]\n\tprune = true\n",
  "init.defaultbranch": "[init]\n\tdefaultBranch = main\n",
  "branch.autosetuprebase": "[branch]\n\tautoSetupRebase = always\n",
  "branch.autosetupmerge": "[branch]\n\tautoSetupMerge = true\n",
  "remote.pushdefault": "[remote]\n\tpushDefault = origin\n",
  "remote.*.tagopt": '[remote "origin"]\n\ttagopt = --no-tags\n',
  "remote.*.gh-resolved": '[remote "origin"]\n\tgh-resolved = base\n',
  "branch.*.vscode-merge-base":
    '[branch "main"]\n\tvscode-merge-base = origin/main\n',
  "branch.*.gh-merge-base": '[branch "main"]\n\tgh-merge-base = main\n',
  "http.*.extraheader":
    '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic sk_prod_invented\n',
};

// A section is safe as a whole: a key with and without a subsection, and one
// that no version of git knows.
const sectionCases: Record<string, string> = {
  gc:
    "[gc]\n\tauto = 0\n\tpruneExpire = now\n\tsomethingNew = 1\n" +
    '[gc "refs/remotes/*"]\n\treflogExpire = 90.days\n',
};

test("every key of the allowlist has a case in this table, and no case is left over", () => {
  assert.deepEqual(
    Object.keys(keyCases).sort(),
    Object.keys(safeKeyReasons).sort(),
  );
  assert.deepEqual(
    Object.keys(sectionCases).sort(),
    Object.keys(safeSections).sort(),
  );
});

test("every key of the allowlist has a reason", () => {
  for (const [name, why] of [
    ...Object.entries(safeKeyReasons),
    ...Object.entries(safeSections),
  ]) {
    assert.notEqual(why.trim(), "", name);
  }
});

for (const [name, text] of Object.entries({ ...keyCases, ...sectionCases })) {
  test(`the key ${name} is not a risk`, () => {
    assert.equal(configFileRisk(text), "");
  });
}

test("keys that name a program or a path are refused and the first one is named", () => {
  const refused: [string, string][] = [
    ['[filter "evil"]\n\tclean = sh -c true\n', "filter.*.clean"],
    ["[core]\n\tfilemode = true\n\tfsmonitor = /bin/x\n", "core.fsmonitor"],
    ["[diff]\n\texternal = sh -c true\n", "diff.external"],
    ["[core]\n\tsshCommand = ssh -v\n", "core.sshcommand"],
    ["[core]\n\tpager = less\n", "core.pager"],
    ["[http]\n\textraheader = x\n", "http.extraheader"],
    ['[http "https://github.com/"]\n\tproxy = http://x\n', "http.*.proxy"],
    ["[include]\n\tpath = /x\n", "include.path"],
    ["[gcx]\n\tauto = 0\n", "gcx.auto"],
    ["[constructor]\n\tx = 1\n", "constructor.x"],
  ];
  for (const [text, name] of refused) {
    assert.equal(configFileRisk(text), name, text);
  }
  // The first refused key is the one named, not a later one.
  assert.equal(
    configFileRisk(
      "[pull]\n\trebase = true\n[core]\n\tpager = a\n\tfsmonitor = b\n",
    ),
    "core.pager",
  );
});

test("a key that names a hook program is refused even in a section that is safe as a whole", () => {
  const refused: [string, string][] = [
    [
      "[gc]\n\tauto = 0\n\trecentObjectsHook = /bin/x\n",
      "gc.recentobjectshook",
    ],
    ['[gc "x"]\n\trecentObjectsHook = /bin/x\n', "gc.*.recentobjectshook"],
    ["[gc]\n\tfutureHookCommand = /bin/x\n", "gc.futurehookcommand"],
    ["[core]\n\thooksPath = .husky/_\n[core]\n\tmyhook = x\n", "core.myhook"],
  ];
  for (const [text, name] of refused) {
    assert.equal(configFileRisk(text), name, text);
  }
  // core.hooksPath stays allowed: the tool's command line overrides it.
  assert.equal(configFileRisk("[core]\n\thooksPath = .husky/_\n"), "");
});

test("a key name outside the fixed character set is never printed", () => {
  assert.equal(
    configFileRisk("[core]\n\tba\u0001d$name = sk_prod_x\n"),
    "unparseable line",
  );
  assert.equal(
    configFileRisk("[co$re]\n\tbare = true\n"),
    "unparseable section header",
  );
  assert.equal(
    configFileRisk("[core\u0001]\n\tbare = true\n"),
    "unparseable section header",
  );
});
