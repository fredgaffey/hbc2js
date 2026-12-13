// deepen-liveness-1214 (critique-liveness / splitast-A section 0): a module
// that src/passes/ast.ts imports or re-exports from sits BEHIND the facade
// and must not import ./ast.ts back -- that is an import cycle (ESM
// tolerates it only while neither side reads the other at evaluation time;
// a top-level const in the loop becomes a TDZ crash). Such a module takes
// what it needs from the lower layer ./ast-walk.ts instead. ALLOW lists the
// existing offenders and may only shrink.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const ALLOW = new Set<string>(["scoped-check.ts"]);

const dir = (): string => join(repoRoot(), "src/passes");
const localImports = (file: string): string[] =>
  [...readFileSync(join(dir(), file), "utf8").matchAll(/from\s*"\.\/([\w-]+\.ts)"/g)].map((m) => m[1]!);

test("facade layering: no module behind src/passes/ast.ts imports ./ast.ts", () => {
  const behind = [...new Set(localImports("ast.ts"))].sort();
  assert.ok(behind.includes("ast-walk.ts") && behind.includes("liveness.ts"), `ast.ts should re-export ast-walk.ts and liveness.ts; saw ${behind.join(", ")}`);
  const offenders = behind.filter((f) => localImports(f).includes("ast.ts"));
  for (const f of offenders) assert.ok(ALLOW.has(f), `${f} imports ./ast.ts but ast.ts imports ${f}: an import cycle; import from ./ast-walk.ts instead`);
  for (const f of ALLOW) assert.ok(offenders.includes(f), `${f} no longer imports ./ast.ts: delete it from ALLOW (the list only shrinks)`);
});
