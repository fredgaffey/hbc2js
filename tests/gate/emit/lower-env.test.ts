// lowerAsm tests for the lower-env.ts family (environment access).
// Split out of lower-asm.test.ts so the basename rule of test:affected selects
// this file when src/emit/lower-env.ts changes (design split-ast-match-lower L4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { lowerAsm } from "../../support/lower-asm.ts";

test("lowerAsm: an env read with no resolveEnv answer names the missing member", () => {
  assert.throws(() => lowerAsm({ asm: ["LoadFromEnvironment r0, r1, 0"] }), /lowerAsm: resolveEnv not faked \(pass ctx\.resolveEnv\)/);
});
