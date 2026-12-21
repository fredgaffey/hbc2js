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
import { CATALOG, KNOWN_INSTALLERS } from "./catalog.ts";
import type { HostPlan } from "./facts.ts";
import { foldPlan, methodTable, type Catalog } from "./fold.ts";
import { eventsPrelude } from "./prelude/events.ts";
import { coveragePrelude } from "./prelude/coverage.ts";
import { uiTreePrelude } from "./prelude/ui-tree.ts";

export type { CrawlAction, CrawlEpisode, CrawlHostPlan, HostPlan, HostValue } from "./facts.ts";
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

const fn = { stub: "emptyFn" } as const;

/** A legacy NativeManifest (or null: the open host) as a plan, with the real
 *  catalog's device tables. Inverse of manifestFromPlan for the real catalog
 *  (pinned in boot-host-catalog.test.ts over every sentinel input). */
export function planFromManifest(m: NativeManifest | null): HostPlan {
  const tables = { sync: methodTable(CATALOG.known, "sync"), promise: methodTable(CATALOG.known, "promise") };
  if (m === null) return { schema: "boot-host/1", open: true, modules: {}, ...tables, startup: [], installers: KNOWN_INSTALLERS };
  const inst = m.installGlobals ?? [];
  return {
    schema: "boot-host/1", open: false, modules: m.present, ...tables,
    startup: [...(m.jsiGlobals ?? []).map((name) => ({ name, value: { stub: "jsi" } as const })), ...Object.entries(m.jsiValues ?? {}).map(([name, json]) => ({ name, value: { json } }))],
    installers: [...KNOWN_INSTALLERS, ...(inst.length === 0 ? [] : [{ kind: "installer", module: "", method: "install", installs: inst.map((name) => ({ name, value: fn })), returns: "true" } as const])],
  };
}

/** A plan, or a legacy manifest / null adapted to one. */
export function asHostPlan(h: HostPlan | NativeManifest | null): HostPlan {
  return h !== null && h.schema === "boot-host/1" ? h : planFromManifest(h);
}

/** The prelude's host section (landing plan BH3): the ONE place the native
 *  side reaches the prelude, `var __hbcHost = <plan JSON>`, plus the generic
 *  interpreter that reads it. boot-equiv.ts buildPrelude splices it in first
 *  inside its IIFE (function declarations hoist; `hostStub` / `expoStub` are
 *  the prelude's own) and calls `hostStartup()` where the startup globals
 *  belong; hostStub's get trap calls `hostInstall`. Plain ES5 JS text, no
 *  Node APIs; the sentinel test allows no other interpolation here. */
export function hostPrelude(plan: HostPlan): string {
  return `
  // Spec 31 §4.2 (L4) / landing plan BH3: the native side, as data (a
  // HostPlan, boot-host/facts.ts). The open host (every name present) has
  // no module table.
  var __hbcHost = ${JSON.stringify(plan)};
  var __hbcNatives = __hbcHost.open ? null : __hbcHost.modules;
  var __hbcPromises = __hbcHost.promise;
  var __hbcSync = __hbcHost.sync;
  // Crawler DD2 / X1: the crawl hook table. Null unless the crawl prelude
  // fragments (added only when plan.crawl is set, T17+) assign it, so
  // B1/B2 runs never consult it. boot-equiv.ts runHook asks its runHook
  // first; its presence also installs the RN$registerCallableModule trap.
  var __hbcCrawlHooks = null;
  function present(n) { return __hbcNatives === null || Object.prototype.hasOwnProperty.call(__hbcNatives, n); }
  function consts(n) { return __hbcNatives !== null && Object.prototype.hasOwnProperty.call(__hbcNatives, n) ? __hbcNatives[n] : null; }
  // A HostValue (facts.ts) stood in under a global's name.
  function hostValue(name, v) {
    if (v.stub === "jsi") return hostStub(name, true, undefined, true);
    if (v.stub === "jsiObject") return hostStub(name, true);
    if (v.stub === "emptyFn") return hostStub(name, false, undefined, true, true);
    if (v.stub === "expo") return expoStub();
    return JSON.parse(JSON.stringify(v.json));
  }
  function hostDefine(name, v) { if (globalThis[name] === undefined) globalThis[name] = hostValue(name, v); }
  // Globals the native side defines before any JS runs, in plan order.
  function hostStartup() { for (var i = 0; i < __hbcHost.startup.length; i++) hostDefine(__hbcHost.startup[i].name, __hbcHost.startup[i].value); }
  // The installers matching a stub method call (InstallerFact): define their
  // globals in plan order; true iff the call returns true ("true" on a bridge
  // stub, unless a matching "void" installer vetoes it).
  function hostInstall(name, p, jsi) {
    var yes = false, veto = false;
    for (var i = 0; i < __hbcHost.installers.length; i++) {
      var f = __hbcHost.installers[i];
      if (f.method !== p) continue;
      var m = new RegExp(f.module).exec(name);
      if (m === null) continue;
      for (var j = 0; j < f.installs.length; j++) {
        var n = f.installs[j].name;
        if (n.indexOf("{lib}") >= 0) {
          if (m[1] === undefined) continue;
          n = n.split("{lib}").join(m[1].charAt(0).toLowerCase() + m[1].slice(1));
        }
        hostDefine(n, f.installs[j].value);
      }
      if (f.returns === "void") veto = true;
      else if (f.returns === "true") yes = true;
    }
    return yes && !veto && jsi !== true;
  }
` + (plan.crawl !== undefined ? crawlFragments() : "");
}

/** Crawler T17 (DD2): the crawl-mode prelude fragments, appended to the host
 *  section only when `plan.crawl` is set, so B1/B2 prelude bytes (pin (a))
 *  never see them. Each fragment is fixed text (no interpolation, AT-27). */
export function crawlFragments(): string {
  return uiTreePrelude() + eventsPrelude() + coveragePrelude();
}
