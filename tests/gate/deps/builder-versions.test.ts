import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { failureLine } from "../../../src/cli/commands/download.ts";
import { builderPackageVersions } from "../../../src/deps/confirm.ts";

describe("package builder versions", () => {
  it("stays on react-native's minor line before trying latest", () => {
    assert.deepEqual(builderPackageVersions("0.72.17", { "@react-native-community/cli": "^11.4.1" }), {
      cli: ["^11.4.1", "latest"],
      metroConfig: ["0.72.17", "~0.72.0", "latest"],
    });
  });

  it("uses the latest CLI when react-native declares none", () => {
    assert.deepEqual(builderPackageVersions("0.85.3", {}).cli, ["latest"]);
  });

  it("reports the builder's error line instead of the command line", () => {
    assert.equal(failureLine("Command failed: npx x\nwarning\nerror Unable to resolve module y\n"), "error Unable to resolve module y");
    assert.equal(failureLine("score 0.10 is below 0.80"), "score 0.10 is below 0.80");
  });
});
