// The table of the names that stand for a Node major (spec 19, ticket 05)
// cannot point at a major the toolset does not pin.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  nodeImage,
  NodeNames,
  nodeMajorOfName,
  SupportedNodeMajors,
  VariantAlpine,
  VariantDebian,
} from "./node.ts";

const oldest = Math.min(...SupportedNodeMajors);

test("every name of the table stands for a pinned major or for an older, unsupported line", () => {
  for (const [name, major] of NodeNames) {
    if (major < oldest) continue;
    assert.ok(
      SupportedNodeMajors.includes(major),
      `${name} stands for Node ${String(major)}, which the toolset does not pin`,
    );
    for (const variant of [VariantDebian, VariantAlpine]) {
      assert.ok(nodeImage(major, variant), `${name}: no ${variant} image`);
    }
  }
});

test("lts, current and latest stand for a supported major", () => {
  for (const name of ["lts", "current", "latest"]) {
    const major = nodeMajorOfName(name);
    assert.ok(major !== undefined, name);
    assert.ok(
      SupportedNodeMajors.includes(major),
      `${name} is ${String(major)}`,
    );
  }
});

test("a name is read in any case and an unknown name stands for nothing", () => {
  assert.equal(nodeMajorOfName("Jod"), 22);
  assert.equal(nodeMajorOfName("JOD"), 22);
  assert.equal(nodeMajorOfName("no-such-name"), undefined);
  assert.equal(nodeMajorOfName("constructor"), undefined);
});

test("the codenames of the supported LTS lines are in the table", () => {
  assert.equal(nodeMajorOfName("jod"), 22);
  assert.equal(nodeMajorOfName("krypton"), 24);
});
