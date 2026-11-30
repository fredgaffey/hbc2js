// Sweep 2026-11-30 (FREE:<name>@* clusters of the static sweep,
// docs/SWEEP-2026-11-26.md "Sweep 6"): every re-swept row was a host global
// the source reads or writes undeclared (`Node`, `IDBKeyRange`,
// `requestIdleCallback`, React Native's `VirtualViewMode`), which hermesc
// compiles to a global-object access and the decompiler prints back as the
// same bare name. The checker's fixed global list did not know them. It now
// also takes the names the BYTECODE accesses on the global object
// (`bytecodeGlobals`), so a faithful global stays quiet while a name the
// bytecode never touches as a global is still FREE.
//   507-host-global-reads: TryGetById of absent and host-provided globals, and
//       a sloppy-mode implicit global write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { bytecodeGlobals, staticFindings } from "../../../tools/sweep/static.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "507-host-global-reads";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`sweep 2026-11-30 FREE:<name>: ${fixture} v${v} --passes=${mode} has no FREE finding and prints expected.txt`, (t) => {
      const hbc = join(dir, `v${v}.hbc`);
      if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
      const r = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
      const globals = bytecodeGlobals(r.module);
      for (const n of ["IDBKeyRange", "Node", "requestIdleCallback", "HostViewMode", "implicitTotal"]) assert.ok(globals.has(n), `bytecodeGlobals lacks ${n}`);
      const bad = staticFindings(r.code, fixture, v, globals).filter((f) => f.check === "FREE");
      assert.deepEqual(bad.map((f) => `${f.sig} ${f.detail}`), []);
      const vm = findHermesVm(96);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-sweep1130-"));
      try {
        const file = join(tmp, "out.js");
        writeFileSync(file, r.code);
        assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}

test("sweep 2026-11-30 FREE:<name>: a name outside the bytecode's global accesses is still FREE", () => {
  const free = (code: string, g: ReadonlySet<string>): string[] => staticFindings(code, "t", 99, g).filter((f) => f.check === "FREE").map((f) => `${f.sig} ${f.detail}`);
  assert.deepEqual(free("function f() { return leakedLocal.x; }", new Set()), ["FREE:<name>@MemberExpression.object leakedLocal"]);
  assert.deepEqual(free("function f() { return leakedLocal.x; }", new Set(["leakedLocal"])), []);
  assert.deepEqual(free("function f() { leaked = 1; }", new Set(["other"])), ["FREE:<name>@assign-target leaked"]);
});
