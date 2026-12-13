// docs/specs/07-pass-ladder.md §2.3 — the ordered list of enabled passes. The
// only place a pass is switched on. `--passes=none` reproduces the M4 baseline
// exactly, which is the required capability (PL-05).
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import { LADDER } from "./ladder.ts";
import type { Rung } from "./ladder.ts";
import type { Pass, Stage } from "./types.ts";

/** A ladder entry as the driver sees it: the pass object with its rung's
 *  ordering metadata (after/before/gate/optIn/rerunOf) merged on. Those
 *  fields come from src/passes/ladder.ts only; any copy on the pass object
 *  itself is dropped. */
function toPass(r: Rung): Pass {
  const { after: _after, before: _before, versions: _versions, optIn: _optIn, rerunOf: _rerunOf, gate: _gate, ...what } = r.pass;
  void [_after, _before, _versions, _optIn, _rerunOf, _gate];
  return {
    ...what,
    ...(r.after !== undefined ? { after: r.after } : {}),
    ...(r.before !== undefined ? { before: r.before } : {}),
    ...(r.gate !== undefined ? { gate: r.gate } : {}),
    ...(r.optIn !== undefined ? { optIn: r.optIn } : {}),
    ...(r.rerunOf !== undefined ? { rerunOf: r.rerunOf } : {}),
  };
}

/** The run order (§2.3), derived from src/passes/ladder.ts: the order, the
 *  reasons and every rung's after/before/gate/opt-in live there. */
export const REGISTRY: readonly Pass[] = LADDER.map(toPass);

/** docs/specs/passes/04-call-shape.md section 4 R3k: the `call-shape` rerun
 *  after `reg-split` (its ladder entry says why). */
export const callShapeLate: Pass = REGISTRY.find((p) => p.name === "call-shape-late")!;

export interface EnabledPassOptions {
  readonly only?: readonly string[];
  readonly skip?: readonly string[];
  readonly stage?: Stage;
  /** `Pass.optIn` rungs to switch on (`--jsx` → `["jsx-recover"]`); an
   *  opt-in rung absent from here (and from `only`) is never selected. */
  readonly optIn?: readonly string[];
}

/**
 * Order is explicit data, not import order. `after`/`before` constraints are
 * validated here, at selection time rather than at run time, so a mis-ordered
 * ladder fails the first test rather than the fortieth fixture.
 *
 * §2.3: every stage-B pass except `expr-rebuild` gets `after: ["expr-rebuild"]`
 * injected before validation.
 */
export function enabledPasses(opts: EnabledPassOptions = {}, registry: readonly Pass[] = REGISTRY): readonly Pass[] {
  // review M5-pass-1 F5: a mistyped `only`/`skip` name, or an `after`/`before`
  // naming a pass that does not exist anywhere in the registry, used to be
  // silently ignored — `--no-pass nonexistent` exited 0 and disabled nothing.
  // Validated against the *whole* registry, not the stage/only/skip-filtered
  // list below: a dependency on a name that exists but got filtered out is
  // fine (its ordering constraint is simply moot); a dependency on a name
  // that never existed anywhere is always a mistake.
  const allNames = new Set(registry.map((p) => p.name));
  for (const name of opts.only ?? []) {
    if (!allNames.has(name)) throw new Hbc2jsError(ErrorCode.E_PASS_ORDER, `--passes names unknown pass "${name}"`, { section: "passes/registry" });
  }
  for (const name of opts.skip ?? []) {
    if (!allNames.has(name)) throw new Hbc2jsError(ErrorCode.E_PASS_ORDER, `--no-pass names unknown pass "${name}"`, { section: "passes/registry" });
  }
  for (const p of registry) {
    for (const dep of [...(p.after ?? []), ...(p.before ?? [])]) {
      if (!allNames.has(dep)) throw new Hbc2jsError(ErrorCode.E_PASS_ORDER, `pass "${p.name}" declares a dependency on unknown pass "${dep}"`, { section: "passes/registry" });
    }
  }

  for (const name of opts.optIn ?? []) {
    if (!allNames.has(name)) throw new Hbc2jsError(ErrorCode.E_PASS_ORDER, `opt-in names unknown pass "${name}"`, { section: "passes/registry" });
  }

  const selected = (p: Pass): boolean => (p.optIn !== true || (opts.optIn?.includes(p.name) ?? false) || (opts.only?.includes(p.name) ?? false)) && (opts.stage === undefined || p.stage === opts.stage) && (opts.only === undefined || opts.only.includes(p.name)) && (opts.skip === undefined || !opts.skip.includes(p.name));
  let list = registry.filter(selected);

  list = list.map((p) => (p.stage === "B" && p.name !== "expr-rebuild" && !(p.after ?? []).includes("expr-rebuild") ? { ...p, after: [...(p.after ?? []), "expr-rebuild"] } : p));

  const position = new Map(list.map((p, i) => [p.name, i]));
  for (const [i, p] of list.entries()) {
    for (const dep of p.after ?? []) {
      const at = position.get(dep);
      if (at !== undefined && at > i) {
        throw new Hbc2jsError(ErrorCode.E_PASS_ORDER, `pass "${p.name}" declares after:["${dep}"] but "${dep}" is registered later`, { section: "passes/registry" });
      }
    }
    for (const dep of p.before ?? []) {
      const at = position.get(dep);
      if (at !== undefined && at < i) {
        throw new Hbc2jsError(ErrorCode.E_PASS_ORDER, `pass "${p.name}" declares before:["${dep}"] but "${dep}" is registered earlier`, { section: "passes/registry" });
      }
    }
  }
  return list;
}
