/** The boot host's entry point (design boothost-C, landing plan BH2): what a
 *  boot comparison consults for the native side. `planHost` folds the catalog
 *  (KNOWN facts, then RULES in order, then the per-app override; the rule is
 *  documented once, in fold.ts) into a HostPlan, and the prelude
 *  (boot-equiv.ts buildPrelude) reads only that plan: present modules, the
 *  device-answer tables (sync / promise), startup globals and installers.
 *  `planFromManifest` adapts a legacy NativeManifest (test literals, the
 *  deprecated `natives` option) and stands in the open host for null. */

import { existsSync, readFileSync } from "node:fs";
import type { NativeManifest, NativeOverride } from "../native-manifest.ts";
import { CATALOG } from "./catalog.ts";
import type { HostPlan } from "./facts.ts";
import { foldPlan, methodTable, type Catalog } from "./fold.ts";

export type { HostPlan, HostValue } from "./facts.ts";
export { HostRuleError, hostInputs, manifestFromPlan, type Catalog } from "./fold.ts";

/** Override schemas read as data (never require/eval of app-supplied code):
 *  `boot-host/1`, and the legacy file with no schema (or `boot-native/1`). */
const OVERRIDE_SCHEMAS: readonly (string | undefined)[] = [undefined, "boot-host/1", "boot-native/1"];

/** Read a per-app override file (boot-native.json) as JSON data; a missing
 *  path is the empty override. An unknown `schema` is an error, not ignored. */
export function readOverride(path: string | undefined): NativeOverride {
  if (path === undefined || !existsSync(path)) return {};
  const ov = JSON.parse(readFileSync(path, "utf8")) as NativeOverride & { schema?: string };
  if (!OVERRIDE_SCHEMAS.includes(ov.schema)) throw new Error(`${path}: unknown boot-native override schema ${JSON.stringify(ov.schema)} (expected boot-host/1)`);
  return ov;
}

/** The host plan for one original bundle source (+ its override, as data or
 *  a boot-native.json path). Pure in (source, override, catalog); throws
 *  HostRuleError when a rule throws or emits a fact that does not survive
 *  JSON. `catalog` is the seam for a substitute catalog (tests). */
export function planHost(source: string, override: NativeOverride | string | undefined = undefined, catalog: Catalog = CATALOG): HostPlan {
  const ov = typeof override === "string" || override === undefined ? readOverride(override) : override;
  return foldPlan(source, ov, catalog);
}

const fn = { stub: "fn" } as const;

/** A legacy NativeManifest (or null: the open host) as a plan, with the real
 *  catalog's device tables. Inverse of manifestFromPlan for the real catalog
 *  (pinned in boot-host-catalog.test.ts over every sentinel input). */
export function planFromManifest(m: NativeManifest | null): HostPlan {
  const tables = { sync: methodTable(CATALOG.known, "sync"), promise: methodTable(CATALOG.known, "promise") };
  if (m === null) return { schema: "boot-host/1", open: true, modules: {}, ...tables, startup: [], installers: [] };
  const inst = m.installGlobals ?? [];
  return {
    schema: "boot-host/1", open: false, modules: m.present, ...tables,
    startup: [...(m.jsiGlobals ?? []).map((name) => ({ name, value: { stub: "jsi" } as const })), ...Object.entries(m.jsiValues ?? {}).map(([name, json]) => ({ name, value: { json } }))],
    installers: inst.length === 0 ? [] : [{ kind: "installer", module: "", method: "install", installs: inst.map((name) => ({ name, value: fn })), returns: "true" }],
  };
}

/** A plan, or a legacy manifest / null adapted to one. */
export function asHostPlan(h: HostPlan | NativeManifest | null): HostPlan {
  return h !== null && h.schema === "boot-host/1" ? h : planFromManifest(h);
}
