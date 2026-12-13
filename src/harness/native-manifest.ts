/** Spec 31 §4.2 / spec 33 L4: the stub host's native-module presence
 *  manifest. Which native modules (legacy `NativeModules`, TurboModules,
 *  Expo modules) exist, with which constants. A module not in `present` is
 *  absent: `nativeModuleProxy.X` is undefined, `__turboModuleProxy("X")` is
 *  null, `expo.modules.X` is undefined, exactly as on a device where it is
 *  not linked. One manifest is derived from the ORIGINAL bundle and handed
 *  to both sides of a comparison, so a stub gap shows up on both.
 *
 *  Derivation rule (first match wins):
 *   1. Per-app override (`boot-native.json` next to the original):
 *      `absent` names are absent, `present` names (object of constants, or
 *      `true`) are present.
 *   2. RN core (Android, new architecture): the curated lists below.
 *   3. Bundle evidence of a *required* module: `getEnforcing('X')`, or an
 *      Expo `requireNativeModule('X')` that is not inside a `try` (a
 *      missing one would crash the app at startup, so a booting app has it),
 *      or a lookup immediately called as a JSI installer
 *      (\`get('ExpoModulesCore')?.installModules()\`), or the last
 *      alternative of a lookup chain \`get(A) || get(B) || get(C)\` (the
 *      library's canonical module; the earlier ones are probes).
 *      Also a module whose absent fallback is a throwing `new Proxy`
 *      (`NativeModules.X ? NativeModules.X : new Proxy(...)`, the
 *      library template's linking error), or one bound to a variable and
 *      dereferenced with no guard anywhere in its factory, or whose factory
 *      throws when it is missing, or named in a library's
 *      "NativeModule.X is null. To fix this issue" error.
 *   4. Bundle evidence of a library's *own* native spec: a lookup call
 *      (`get` / `requireOptionalNativeModule` / `requireNativeModule`) that
 *      is the last expression of its Metro factory, i.e. a codegen-style
 *      `Native<X>` module whose whole job is to export that one module. A
 *      library ships its spec module with its native code.
 *   5. Anything else (earlier alternatives in `A || B`, `try { ... }`,
 *      `null != get(...)`, `NativeModules.X &&`) is absent. */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CATALOG } from "./boot-host/catalog.ts";
import type { NativeConstants } from "./boot-host/facts.ts";
import { foldManifest, methodTable } from "./boot-host/fold.ts";

export type { NativeConstants } from "./boot-host/facts.ts";
// The evidence scanners and the data tables live in ./boot-host/ (landing
// plan boothost BH1); re-exported here for existing callers.
export { bundleEvidence, installGlobalEvidence, jsiGlobalEvidence, jsiValueEvidence } from "./boot-host/evidence.ts";
export { EMBEDDED_MANIFEST } from "./boot-host/catalog.ts";

export interface NativeManifest {
  readonly schema: "boot-native/1";
  /** Present modules and their constants (`getConstants()` result, and
   *  readable as properties, as RN's legacy bridge and Expo modules expose
   *  them). */
  readonly present: Readonly<Record<string, NativeConstants>>;
  /** JSI globals (`global.__<x>ModuleProxy`) the native side installs
   *  before any JS runs and the bundle reads without installing them itself
   *  (reanimated 2.0-2.2, corpus a08); the stub host stands in a recording
   *  host object for each. Absent when there are none. */
  readonly jsiGlobals?: readonly string[];
  /** JSI globals a bridge module's `install()` defines (#37612, MMKV-style
   *  storage: `install()` returns true and the library then calls
   *  `global.getStringMMKV(...)`). The stub host defines each as a recording
   *  function on the first `install()` call. See `installGlobalEvidence`. */
  readonly installGlobals?: readonly string[];
  /** JSI globals with a value the native side defines and the bundle checks
   *  against its own JS (reanimated 3's `_REANIMATED_VERSION_CPP` must equal
   *  its `jsVersion` module, corpus a15). See `jsiValueEvidence`. */
  readonly jsiValues?: Readonly<Record<string, string>>;
}

/** The per-app override file, looked for next to the original bundle. */
export const NATIVE_OVERRIDE_FILE = "boot-native.json";

/** RN core native modules an Android release app links, with their fixed
 *  constants (catalog.ts KNOWN `module` facts). */
export const RN_CORE_PRESENT: Readonly<Record<string, NativeConstants>> = Object.fromEntries(CATALOG.known.flatMap((f) => f.kind === "module" ? [[f.name, f.constants ?? {}]] : []));
/** RN core modules absent on an Android release device (KNOWN `absent` facts). */
export const RN_CORE_ABSENT: readonly string[] = CATALOG.known.flatMap((f) => f.kind === "absent" ? [f.name] : []);
/** Device answers to promise / sync methods (KNOWN `promise` / `sync` facts),
 *  as the module -> method -> value tables the prelude serialises. */
export const PROMISE_METHODS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = methodTable(CATALOG.known, "promise");
export const SYNC_METHODS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = methodTable(CATALOG.known, "sync");

export interface NativeOverride {
  readonly present?: Readonly<Record<string, NativeConstants | true>>;
  readonly absent?: readonly string[];
}

function readOverride(path: string | undefined): NativeOverride {
  if (path === undefined || !existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as NativeOverride;
}

/** The override file for an original bundle path (`boot-native.json` in its
 *  directory), or undefined. */
export function overrideFor(originalPath: string): string | undefined {
  const p = join(dirname(originalPath), NATIVE_OVERRIDE_FILE);
  return existsSync(p) ? p : undefined;
}

/** Derive the manifest for one bundle source (the original's), per the rule
/** Derive the manifest for one bundle source (the original's), per the rule
 *  in this file's header: a fold of the boot-host catalog (KNOWN facts, then
 *  RULES in order, then the override; see boot-host/fold.ts). */
export function deriveNativeManifest(source: string, override: NativeOverride | string | undefined = undefined): NativeManifest {
  const ov = typeof override === "string" || override === undefined ? readOverride(override) : override;
  return foldManifest(source, ov, CATALOG);
}
