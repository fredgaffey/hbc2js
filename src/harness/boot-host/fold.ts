/** The fold from catalog facts (+ override) to the NativeManifest the
 *  prelude consumes today (landing plan boothost BH1). The fold order is the
 *  contract deriveNativeManifest always had:
 *   1. KNOWN modules, minus the override's absences;
 *   2. RULE modules in rule order, unless absent (KNOWN absences + the
 *      override's) or already present (the first fact wins);
 *   3. the override's present modules (each replaces what was there);
 *   4. RULE constants onto present modules, under the keys the override set.
 *  Every module's constants start from its KNOWN constants facts. */

import type { NativeManifest, NativeOverride } from "../native-manifest.ts";
import type { FactRule, HostFact, NativeConstants } from "./facts.ts";

export interface Catalog {
  readonly known: readonly HostFact[];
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

/** Every rule's facts, in rule order. */
export function ruleFacts(rules: readonly FactRule[], source: string): HostFact[] {
  const out: HostFact[] = [];
  for (const r of rules) {
    let facts: HostFact[];
    try { facts = [...r.derive(source)]; } catch (e) { throw new HostRuleError(r.id, e); }
    for (const f of facts) if (!survivesJson(f)) throw new HostRuleError(r.id, new TypeError(`fact does not survive JSON: ${f.kind}`));
    out.push(...facts);
  }
  return out;
}

/** The KNOWN facts of one per-method kind as today's module -> method -> value table. */
export function methodTable(known: readonly HostFact[], kind: "sync" | "promise"): Record<string, Record<string, unknown>> {
  const t: Record<string, Record<string, unknown>> = {};
  for (const f of known) if (f.kind === kind) (t[f.module] ??= {})[f.method] = f.value;
  return t;
}

export function foldManifest(source: string, ov: NativeOverride, catalog: Catalog): NativeManifest {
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
  const jsi: string[] = [];
  const vals: Record<string, string> = {};
  const inst: string[] = [];
  for (const f of facts) {
    if (f.kind === "global" && "stub" in f.value && f.value.stub === "jsi") jsi.push(f.name);
    else if (f.kind === "global" && "json" in f.value && typeof f.value.json === "string") vals[f.name] = f.value.json;
    else if (f.kind === "installer") for (const i of f.installs) inst.push(i.name);
  }
  return { schema: "boot-native/1", present: sorted, ...(jsi.length > 0 ? { jsiGlobals: jsi } : {}), ...(inst.length > 0 ? { installGlobals: inst } : {}), ...(Object.keys(vals).length > 0 ? { jsiValues: vals } : {}) };
}
