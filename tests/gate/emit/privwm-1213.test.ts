// privwm-1213: docs/BUGS.md 2026-11-10 row "review-1110 iife/private" --
// lowered (unfolded) private names were symbol-keyed properties, which differ
// from the VM on Proxies (790: `#x in proxy` true, traps ran), objects that
// cannot be extended (791: stamping a field through a base constructor's
// `return o` threw) and reflection (792: getOwnPropertySymbols listed them).
// The lowering now keeps one WeakMap per private name (docs/specs/passes/
// 24-class-recover.md section 1.7). Each fixture's expected.txt is the v98
// and v99 Hermes VMs' output (they agree); both --passes modes are run, and
// `--passes=none` is the one that exercises the lowering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const run = (code: string): string => {
  const out: string[] = [];
  try {
    runInNewContext(code, { print: (...a: unknown[]) => out.push(a.map(String).join(" ")) });
  } catch (e) {
    out.push(`THROW ${String(e)}`);
  }
  return out.join("\n") + "\n";
};

const cases = [
  { title: "a private name ignores a Proxy's traps", fixture: "790-private-name-proxy" },
  { title: "a private name stamps onto a frozen object", fixture: "791-private-name-frozen-stamp" },
  { title: "a private name is invisible to reflection", fixture: "792-private-name-reflection" },
] as const;

for (const c of cases) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", c.fixture);
  const expected = readFileSync(join(dir, "expected.txt"), "utf8");
  for (const version of ["v98", "v99"]) {
    for (const mode of ["none", "on"] as const) {
      test(`privwm-1213: ${c.title} (${c.fixture} ${version} --passes=${mode})`, () => {
        const file = join(dir, `${version}.hbc`);
        assert.ok(existsSync(file), `${file} missing; run tests/fixtures/build.sh`);
        const code = decompile(new Uint8Array(readFileSync(file)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} }).code;
        assert.equal(run(code), expected);
      });
    }
  }
}

test("privwm-1213: the lowering keeps no symbol-keyed private name (790 v99 --passes=none)", () => {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", "790-private-name-proxy");
  const code = decompile(new Uint8Array(readFileSync(join(dir, "v99.hbc"))), { passes: { none: true } }).code;
  assert.doesNotMatch(code, /Symbol\("#/);
  assert.match(code, /__hbc_privName\("#x"\)/);
});
