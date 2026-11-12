// A module for `node --import` that a process-seam test passes to the program:
// the Check package.manifest throws while the tool decides whether it applies,
// so that list-checks writes its warning on stderr (spec 15, ticket 01) in a
// real child process. No project text can trigger that warning since the depth
// guard of spec 15, ticket 02, and the program has no switch for it.
import "../checks/all.ts";
import { implementation } from "../checks/check.ts";
import { registry } from "../checks/registry.ts";

const id = "package.manifest";
const original = implementation(id);
if (original === undefined) {
  throw new Error(`${id} is not implemented`);
}
registry.set(id, {
  ...original,
  applicability() {
    throw new Error("the applicability of this Check always fails");
  },
});
