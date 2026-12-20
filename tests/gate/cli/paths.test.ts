// S1 of the CLI split (design split-cli-device.md §1/§4): packageRoot() is the one import.meta.url
// anchor of src/cli/**. It replaces the two `dirname(import.meta.url) + ".."` sites (setup-vm's
// get-hermesc.sh, `help skill`'s SKILL.md), whose depth would silently change when files move.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { packageRoot } from "../../../src/cli/shared/paths.ts";

test("packageRoot() is the package root: package.json, tools/get-hermesc.sh and the skill file sit under it", () => {
  const root = packageRoot();
  assert.equal(root, repoRoot());
  for (const rel of ["package.json", join("tools", "get-hermesc.sh"), join(".claude", "skills", "hbc2js", "SKILL.md")]) {
    assert.ok(existsSync(join(root, rel)), `${rel} must exist under packageRoot() (${root})`);
  }
});
