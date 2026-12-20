/** The fold from catalog facts (+ override) to the HostPlan the prelude
 *  consumes (NativeManifest is a legacy view of it, manifestFromPlan). THE derivation rule (native-manifest.ts and spec 31 link
 *  here; the scanners that produce the rule facts live in evidence.ts):
 *   1. KNOWN modules, minus the override's absences;
 *   2. RULE modules in rule order, unless absent (KNOWN absences + the
 *      override's) or already present (the first fact wins);
 *   3. the override's present modules (each replaces what was there:
 *      replace, not merge, for `module` constants; see the F5 note in the
 *      design critique, a decision pending);
 *   4. RULE constants onto present modules, under the keys the override set.
 *  Every module's constants start from its KNOWN constants facts.
 *
 *  Deliberate precedence (not an accident of the old code): KNOWN constants <
 *  the module fact's own < RULE constants < keys the override sets. Rule
 *  constants are applied after the override and overwrite KNOWN values for the
 *  same keys (the old code only filled a null hole); the override's own keys
 *  still win. Rule constants never make a module present.
 *
 *  Every fact a rule emits must be consumed here (see RuleFact): one that is
 *  not raises HostRuleError instead of being silently dropped. */

import type { NativeManifest, NativeOverride } from "../native-manifest.ts";
import type { FactRule, HostPlan, InstallerFact, KnownFact, NativeConstants, RuleFact } from "./facts.ts";

export interface Catalog {
  readonly known: readonly KnownFact[];
  readonly rules: readonly FactRule[];
}

/** A rule threw, or produced a fact that does not survive JSON (the prelude
 *  receives facts as JSON text: a function or an undefined would silently
 *  turn into null or vanish there). */
export class HostRuleError extends Error {
  readonly id: string;
  constructor(id: string, cause: unknown) {
    super(`boot-host rule ${id}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "HostRuleError";
    this.id = id;
  }
}

function survivesJson(v: unknown): boolean {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(survivesJson);
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) return Object.values(v).every(survivesJson);
  return false;
}

/** Why the fold would ignore this rule fact, or "" if it consumes it. */
function unconsumed(f: RuleFact): string {
  const k = (f as { kind: string }).kind;
  if (k === "module" || k === "constants" || k === "installer") return "";
  if (k === "global") {
    const v = (f as Extract<RuleFact, { kind: "global" }>).value;
    if ("stub" in v ? v.stub === "jsi" : typeof v.json === "string") return "";
    return "global value other than {stub:\"jsi\"} / string {json}";
  }
  return `${k} is a KNOWN-only kind`;
}

/** Every rule's facts, in rule order. */
export function ruleFacts(rules: readonly FactRule[], source: string): RuleFact[] {
  const out: RuleFact[] = [];
  for (const r of rules) {
    let facts: RuleFact[];
    try { facts = [...r.derive(source)]; } catch (e) { throw new HostRuleError(r.id, e); }
    for (const f of facts) if (!survivesJson(f)) throw new HostRuleError(r.id, new TypeError(`fact does not survive JSON: ${f.kind}`));
    for (const f of facts) { const why = unconsumed(f); if (why) throw new HostRuleError(r.id, new TypeError(`fact not consumed by the fold: ${why}`)); }
    out.push(...facts);
  }
  return out;
}

/** The KNOWN facts of one per-method kind as today's module -> method -> value table. */
export function methodTable(known: readonly KnownFact[], kind: "sync" | "promise"): Record<string, Record<string, unknown>> {
  const t: Record<string, Record<string, unknown>> = {};
  for (const f of known) if (f.kind === kind) (t[f.module] ??= {})[f.method] = f.value;
  return t;
}

export function foldPlan(source: string, ov: NativeOverride, catalog: Catalog): HostPlan {
  const ovAbsent = ov.absent ?? [];
  const base: Record<string, NativeConstants> = {};
  for (const f of catalog.known) if (f.kind === "constants") base[f.module] = { ...(base[f.module] ?? {}), ...f.constants };
  const absent = new Set([...ovAbsent, ...catalog.known.flatMap((f) => f.kind === "absent" ? [f.name] : [])]);
  const present: Record<string, NativeConstants> = {};
  const add = (name: string, c?: NativeConstants): void => { present[name] = { ...(base[name] ?? {}), ...(c ?? {}) }; };
  for (const f of catalog.known) if (f.kind === "module" && !ovAbsent.includes(f.name)) add(f.name, f.constants);
  const facts = ruleFacts(catalog.rules, source);
  for (const f of facts) if (f.kind === "module" && !absent.has(f.name) && !(f.name in present)) add(f.name, f.constants);
  for (const [k, v] of Object.entries(ov.present ?? {})) add(k, v === true ? undefined : v);
  for (const f of facts) {
    if (f.kind !== "constants" || present[f.module] === undefined) continue;
    const set = ov.present?.[f.module];
    present[f.module] = { ...present[f.module], ...f.constants, ...(typeof set === "object" ? set : {}) };
  }
  const sorted: Record<string, NativeConstants> = {};
  for (const k of Object.keys(present).sort()) sorted[k] = present[k]!;
  const startup: { name: string; value: HostPlan["startup"][number]["value"] }[] = [];
  const installers: HostPlan["installers"][number][] = catalog.known.filter((f): f is InstallerFact => f.kind === "installer");
  for (const f of facts) {
    if (f.kind === "global") startup.push({ name: f.name, value: f.value });
    else if (f.kind === "installer") installers.push(f);
  }
  return { schema: "boot-host/1", open: false, modules: sorted, sync: methodTable(catalog.known, "sync"), promise: methodTable(catalog.known, "promise"), startup, installers };
}

/** The legacy NativeManifest fields read off a plan (manifestFromPlan; since
 *  BH3 the prelude reads the plan itself, boot-host/index.ts hostPrelude).
 *  ruleFacts admits only `{stub:"jsi"}` and string `{json}` startup globals,
 *  the two this view can carry; installGlobals are the names of the generic
 *  (module "") installers, never the KNOWN library installers'. */
export function hostInputs(plan: HostPlan): { natives: HostPlan["modules"] | null; promises: HostPlan["promise"]; sync: HostPlan["sync"]; installGlobals: string[]; jsiGlobals: string[]; jsiValues: Record<string, string> } {
  const jsiGlobals: string[] = [];
  const jsiValues: Record<string, string> = {};
  for (const g of plan.startup) {
    if ("stub" in g.value && g.value.stub === "jsi") jsiGlobals.push(g.name);
    else if ("json" in g.value && typeof g.value.json === "string") jsiValues[g.name] = g.value.json;
  }
  return { natives: plan.open ? null : plan.modules, promises: plan.promise, sync: plan.sync, installGlobals: plan.installers.flatMap((f) => f.module === "" ? f.installs.map((i) => i.name) : []), jsiGlobals, jsiValues };
}

/** The legacy NativeManifest view of a (closed) plan. */
export function manifestFromPlan(plan: HostPlan): NativeManifest {
  const { jsiGlobals: jsi, installGlobals: inst, jsiValues: vals } = hostInputs(plan);
  return { schema: "boot-native/1", present: plan.modules, ...(jsi.length > 0 ? { jsiGlobals: jsi } : {}), ...(inst.length > 0 ? { installGlobals: inst } : {}), ...(Object.keys(vals).length > 0 ? { jsiValues: vals } : {}) };
}

export function foldManifest(source: string, ov: NativeOverride, catalog: Catalog): NativeManifest {
  return manifestFromPlan(foldPlan(source, ov, catalog));
}
