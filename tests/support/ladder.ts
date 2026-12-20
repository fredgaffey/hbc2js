// Test helper: a rung's ladder metadata (after/before/gate/optIn/rerunOf) as
// the driver sees it. Since the explicit ladder (src/passes/ladder.ts) pass
// objects carry none of it; read it from the derived REGISTRY entry instead.
import { REGISTRY } from "../../src/passes/registry.ts";
import { gateAllows } from "../../src/passes/ladder.ts";
import type { LayoutClass } from "../../src/parse/types.ts";
import type { Pass } from "../../src/passes/types.ts";

/** The REGISTRY entry (pass + ladder metadata) for rung `name`. */
export function ladderEntry(name: string): Pass {
  const p = REGISTRY.find((q) => q.name === name);
  if (p === undefined) throw new Error(`no ladder rung named "${name}"`);
  return p;
}

/** Does rung `name`'s ladder gate admit (hbcVersion, layout)? */
export function rungAllows(name: string, hbcVersion: number, layout: string): boolean {
  return gateAllows(ladderEntry(name).gate, hbcVersion, layout as LayoutClass);
}
