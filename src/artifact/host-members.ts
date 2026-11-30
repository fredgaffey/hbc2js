// src/artifact/host-members.ts — spec 27 §L3 receiver tracking for the
// JS<->native seam join (`index/host-members.jsonl`).
//
// The seam join (`src/native/seams.ts`) only has string-uses, which record
// WHICH properties a function reads, never off WHAT; so every property read
// in a function that mentions `NativeModules` (`Error`, `Function`, a method
// name) used to be a candidate module name (101-733 `js-only` rows per real
// app on the 2026-11-30 held-out sweep). The register walk that proves
// receivers already exists — the `require(N)` points-to pass
// (`src/artifact/points-to.ts` `walkOne`) — so rather than a second, weaker
// lattice, that walk records raw `HostFact`s on its final pass and this file
// turns them into rows. A value is a host when it is:
//   - `NativeModules`/`TurboModuleRegistry` read off the global object, or
//     off a proven module value (`_reactNative.NativeModules`);
//   - for TurboModuleRegistry only: a module M some function reads
//     `.getEnforcing` off — React Native's codegen specs import the registry
//     by relative path (`r(d[0]).getEnforcing("X")`), and no other module in
//     a bundle exports that exact member. A `.get("X")` literal is a seam ONLY
//     on such a module (a bare `.get` is far too common — `Map#get`).
//
// Not a semantic file (`write.ts` keeps it out of `semanticFiles`): the
// artifact hash is unchanged, and a reader treats the table as optional.
import type { HostMemberRow } from "./schema.ts";

export type HostName = HostMemberRow["host"];
export const HOSTS: ReadonlySet<string> = new Set<HostName>(["NativeModules", "TurboModuleRegistry"]);
/** The host that is itself a function: `requireNativeComponent("X")` names a
 *  native view component. Proven when the callee is this name read off a
 *  proven module (`_reactNative.requireNativeComponent`, kept an `export`
 *  value so the call edge still resolves) or off the global object. */
export const COMPONENT_HOST: HostName = "requireNativeComponent";
/** The TurboModuleRegistry lookup members whose first literal argument names a module. */
export const TURBO_LOOKUPS: ReadonlySet<string> = new Set(["get", "getEnforcing"]);
/** The member that identifies a module as TurboModuleRegistry. */
export const TURBO_MARKER = "getEnforcing";

export type HostFact =
  /** `<host>.<sid>` — a member read off a proven host value. */
  | { readonly kind: "host-read"; readonly fn: number; readonly host: HostName; readonly sid: number }
  /** `<host>.<member>(<argSid literal>, ...)`. */
  | { readonly kind: "host-call"; readonly fn: number; readonly host: HostName; readonly member: string; readonly argSid: number }
  /** `<module M>.<member>` read (recorded only for `TURBO_MARKER`). */
  | { readonly kind: "module-read"; readonly fn: number; readonly module: number; readonly member: string }
  /** `<module M>.<member>(<argSid literal>, ...)` (recorded only for `TURBO_LOOKUPS`). */
  | { readonly kind: "module-call"; readonly fn: number; readonly module: number; readonly member: string; readonly argSid: number }
  /** `requireNativeComponent(<argSid literal>, ...)` on a proven host value. */
  | { readonly kind: "component-call"; readonly fn: number; readonly argSid: number };

/** Raw walk facts -> rows, aggregated per `(fn, host, sid)` and sorted. Pure. */
export function buildHostMemberRows(facts: readonly HostFact[]): HostMemberRow[] {
  const turboModules = new Set<number>();
  for (const f of facts) if (f.kind === "module-read" && f.member === TURBO_MARKER) turboModules.add(f.module);

  const counts = new Map<string, { fn: number; host: HostName; sid: number; n: number }>();
  const add = (fn: number, host: HostName, sid: number): void => {
    const key = `${fn}:${host}:${sid}`;
    const hit = counts.get(key);
    if (hit !== undefined) hit.n++;
    else counts.set(key, { fn, host, sid, n: 1 });
  };
  for (const f of facts) {
    if (f.kind === "host-read" && f.host === "NativeModules") add(f.fn, "NativeModules", f.sid);
    else if (f.kind === "host-call" && f.host === "TurboModuleRegistry" && TURBO_LOOKUPS.has(f.member)) add(f.fn, "TurboModuleRegistry", f.argSid);
    else if (f.kind === "component-call") add(f.fn, "requireNativeComponent", f.argSid);
    else if (f.kind === "module-call" && TURBO_LOOKUPS.has(f.member) && turboModules.has(f.module)) add(f.fn, "TurboModuleRegistry", f.argSid);
  }
  return [...counts.values()].sort((a, b) => a.fn - b.fn || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0) || a.sid - b.sid);
}
