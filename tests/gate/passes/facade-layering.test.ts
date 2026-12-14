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
import { dirname, join, relative, resolve } from "node:path";
import { repoRoot } from "../../support/paths.ts";

// `import type` / `export type` edges are skipped (TypeScript erases them, so
// they are no runtime cycle): that removed the generator-shape.ts and
// restructure.ts false positives (ast.ts -> types.ts -> tree.ts, type-only).
const ALLOW = new Set<string>(["scoped-check.ts"]);

const dir = (): string => join(repoRoot(), "src/passes");
/** Relative imports/re-exports of `file` (a path under src/passes) that
 *  resolve inside src/passes, as paths relative to it (`./x.ts`, `./sub/x.ts`
 *  and `../`-paths all count; `import * as`, `export ... from` too). */
const localImports = (file: string): string[] => {
  const abs = join(dir(), file);
  const out: string[] = [];
  for (const m of readFileSync(abs, "utf8").matchAll(/(?:\b(import|export)\s+(type\s+)?[^;"]*?from|\bimport)\s*\(?\s*"(\.{1,2}\/[^"]+\.ts)"/g)) {
    if (m[2] !== undefined) continue;
    const rel = relative(dir(), resolve(dirname(abs), m[3]!));
    if (!rel.startsWith("..")) out.push(rel);
  }
  return out;
};

test("facade layering: no module behind src/passes/ast.ts imports ./ast.ts, directly or transitively", () => {
  const direct = [...new Set(localImports("ast.ts"))].sort();
  assert.ok(direct.includes("ast-walk.ts") && direct.includes("liveness.ts"), `ast.ts should re-export ast-walk.ts and liveness.ts; saw ${direct.join(", ")}`);
  // Every src/passes module ast.ts reaches (prelanding-liveness 4: a cycle
  // through a sibling, ast-walk.ts -> x.ts -> ast.ts, is a cycle too). The
  // walk does not continue through ast.ts itself.
  const behind = new Set<string>();
  const todo = [...direct];
  while (todo.length > 0) {
    const f = todo.pop()!;
    if (f === "ast.ts" || behind.has(f)) continue;
    behind.add(f);
    todo.push(...localImports(f));
  }
  const offenders = [...behind].filter((f) => localImports(f).includes("ast.ts")).sort();
  console.log(`facade layering: ${behind.size} modules behind ast.ts; offenders ${offenders.join(", ") || "none"}`);
  for (const f of offenders) assert.ok(ALLOW.has(f), `${f} imports ./ast.ts but ast.ts reaches ${f}: an import cycle; import from ./ast-walk.ts instead`);
  for (const f of ALLOW) assert.ok(offenders.includes(f), `${f} no longer imports ./ast.ts: delete it from ALLOW (the list only shrinks)`);
});
