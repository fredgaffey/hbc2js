// Landing plan boothost BH4: the boot projection (spec 33 §3) lives with the
// host that produces the records it reads. `project()` is projectBootTrace +
// observeRun + the factory-throw scans exportBootProof made inline; the
// native-entry allowlist is derived from the prelude's own gated
// `callRecord("<literal>")` sites, so a new recorded entry point cannot be
// silently dropped by a hand-kept copy (boothost-A finding 4).
import { buildPrelude } from "../boot-equiv.ts";
import type { Trace, TraceRecord } from "../trace.ts";
import type { HostPlan } from "./facts.ts";
import type { NormOp } from "../../crawl/shared/tree.js";

export const PROBE_FN = "__HBC_BOOT_PROBE__";

/** The literal function names the prelude records through `nativeGate()`. */
export function nativeEntryPoints(prelude: string): Set<string> {
  const out = new Set<string>();
  for (const m of prelude.matchAll(/nativeGate\(\)\) callRecord\("([^"]+)"/g)) out.add(m[1]!);
  return out;
}

/** The native entry points of today's prelude (open host, B1, Metro). */
export const NATIVE_FNS: ReadonlySet<string> = nativeEntryPoints(buildPrelude(0, 64, true, null, null));

/** A projected native call: a literal entry point, or a call on a turbo /
 *  bridge module stub (`turboModule.<M>.<m>`, `nativeModule.<M>.<m>`). */
export function isNativeFn(fn: string): boolean {
  return NATIVE_FNS.has(fn) || fn.startsWith("turboModule.") || fn.startsWith("nativeModule.");
}

/** The prelude JSON-encodes most arguments (`enc`); show a JSON string
 *  unquoted so a hand-built record (`["DeviceInfo"]`) and a recorded one
 *  (`["\"DeviceInfo\""]`) project identically. */
export function plain(v: unknown): string {
  if (typeof v === "string") {
    if (v.startsWith('"')) {
      try {
        const p: unknown = JSON.parse(v);
        if (typeof p === "string") return p;
      } catch { /* not JSON: keep as is */ }
    }
    return v;
  }
  return String(v);
}

export interface ProjectOptions {
  /** Original module ids to drop (substituted ids, spec 29 §5). */
  readonly mask?: ReadonlySet<number>;
  /** Keep at most this many projected native calls. */
  readonly firstNative?: number;
  /** The host plan both sides booted under. Given: calls on the JSI-global
   *  stubs it installs are projected too (`jsi <fn> <args...>`, Fred 14 Dec),
   *  in their own firstNative window so the `native` entries are unchanged. */
  readonly plan?: HostPlan;
  /** Crawler T17: also return the crawl-mode `ui.op` stream (`uiOps`). */
  readonly crawl?: boolean;
}

/** §3 B2: what the run window produced on one side. */
export interface RunObservation {
  readonly runApplication: string | null;
  readonly views: string[];
  readonly commits: number;
  /** First error that reached ErrorUtils or escaped a drained callback. */
  readonly fatal: string | null;
}

/** The factory-probe throw records: the first one (id + its message, "" when
 *  none) and the first message any of them carries. */
export interface ThrowScan {
  readonly first: { readonly id: string; readonly message: string } | null;
  readonly firstWithMessage: string | null;
}

export interface Projection {
  readonly projection: string[];
  readonly run: RunObservation;
  readonly throws: ThrowScan;
  /** Only with `crawl: true`: the `ui.op` records, in order (uiOpRecords). */
  readonly uiOps?: NormOp[];
}

type Rec = { k?: string; fn?: string; args?: readonly unknown[]; throws?: unknown; phase?: string; name?: string; message?: string };
type AnyTrace = Trace | readonly TraceRecord[] | readonly unknown[];

function recordsOf(trace: AnyTrace): readonly Rec[] {
  return (Array.isArray(trace) ? trace : (trace as Trace).records) as readonly Rec[];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a recorded call's fn is a call on a JSI-global stub of `plan`:
 *  its root (the text before the first \`.\` or \`(\`) is a startup global
 *  served as a stub, or a global an installer defines (\`{lib}\` names match
 *  any library name). JSON-valued globals never record calls. */
export function jsiGlobalMatcher(plan: HostPlan): (fn: string) => boolean {
  const names = new Set<string>();
  const templates: RegExp[] = [];
  const add = (n: string): void => {
    if (n.includes("{lib}")) templates.push(new RegExp(`^${n.split("{lib}").map(escapeRe).join("[A-Za-z]+")}$`));
    else names.add(n);
  };
  for (const s of plan.startup) if ("stub" in s.value) add(s.name);
  for (const f of plan.installers) for (const i of f.installs) add(i.name);
  return (fn) => {
    const root = fn.split(/[.(]/, 1)[0]!;
    return names.has(root) || templates.some((t) => t.test(root));
  };
}

/** §3: the boot projection. Entries are `enter <id>`, `exit <id>`,
 *  `throw <id>`, `registerComponent <key>`, and `native <fn> <args...>` for
 *  a native interaction made while a tracked, unmasked factory is on the
 *  stack (and, given the host plan, `jsi <fn> <args...>` for a call on a
 *  JSI-global stub). Raw Metro `__d`/`__r`, out-of-factory calls, log text, timers and
 *  timings never appear. */
export function projectRecords(trace: AnyTrace, opts: ProjectOptions = {}): string[] {
  const records = recordsOf(trace);
  const mask = opts.mask ?? new Set<number>();
  const cap = opts.firstNative ?? Number.POSITIVE_INFINITY;
  const out: string[] = [];
  const stack: { id: number; masked: boolean }[] = [];
  let tracked = 0;
  let natives = 0;
  let jsis = 0;
  const isJsi = opts.plan !== undefined ? jsiGlobalMatcher(opts.plan) : (): boolean => false;
  for (const r of records) {
    if (r.k !== "call" || typeof r.fn !== "string") continue;
    const args = r.args ?? [];
    if (r.fn === PROBE_FN) {
      const ev = plain(args[0]);
      const id = Number(plain(args[1]));
      if (ev === "enter") {
        const masked = mask.has(id);
        stack.push({ id, masked });
        if (!masked) { tracked++; out.push(`enter ${id}`); }
      } else if (ev === "exit" || ev === "throw") {
        // Pop to the matching frame (a throw unwinds every frame above it).
        let i = stack.length - 1;
        while (i >= 0 && stack[i]!.id !== id) i--;
        if (i < 0) continue;
        for (const f of stack.splice(i)) if (!f.masked) tracked--;
        if (!mask.has(id)) out.push(`${ev} ${id}`);
      }
      continue;
    }
    if (r.fn === "registerComponent") {
      out.push(`registerComponent ${plain(args[0])}`);
      continue;
    }
    if (tracked > 0 && isNativeFn(r.fn) && natives < cap) {
      natives++;
      out.push(["native", r.fn, ...args.map(plain)].join(" "));
    } else if (tracked > 0 && !isNativeFn(r.fn) && isJsi(r.fn) && jsis < cap) {
      jsis++;
      out.push(["jsi", r.fn, ...args.map(plain)].join(" "));
    }
  }
  return out;
}

export function observeRecords(trace: AnyTrace): RunObservation {
  let runApplication: string | null = null;
  const views: string[] = [];
  let commits = 0;
  let fatal: string | null = null;
  for (const r of recordsOf(trace)) {
    if (r.k === "err" && r.phase === "run") { fatal ??= `${String(r.name)}: ${String(r.message)}`; continue; }
    if (r.k !== "call") continue;
    if (r.fn === "AppRegistry.runApplication") runApplication ??= plain(r.args?.[0]);
    else if (r.fn === "ui.view") views.push(plain(r.args?.[0]));
    else if (r.fn === "ui.commit") commits++;
  }
  return { runApplication, views, commits, fatal };
}

export function throwScan(trace: AnyTrace): ThrowScan {
  let first: ThrowScan["first"] = null;
  let firstWithMessage: string | null = null;
  for (const r of recordsOf(trace)) {
    if (r.k !== "call" || r.fn !== PROBE_FN || r.args?.[0] !== "throw") continue;
    first ??= { id: String(r.args[1]), message: String(r.throws ?? "") };
    if (r.throws !== undefined) { firstWithMessage = String(r.throws); break; }
  }
  return { first, firstWithMessage };
}

/** One side's boot trace, read: projection, run observation, throw scans. */
export function project(trace: AnyTrace, opts: ProjectOptions = {}): Projection {
  const p = { projection: projectRecords(trace, opts), run: observeRecords(trace), throws: throwScan(trace) };
  return opts.crawl === true ? { ...p, uiOps: uiOpRecords(trace) } : p;
}

/** Crawler T17: the crawl-mode op stream, each `ui.op` record's op in
 *  shared/tree.js normal form. Never part of the B1/B2 projection: `ui.op`
 *  is not a native entry point and not a JSI-global call. */
export function uiOpRecords(trace: AnyTrace): NormOp[] {
  const out: NormOp[] = [];
  for (const r of recordsOf(trace)) if (r.k === "call" && r.fn === "ui.op") out.push(r.args?.[0] as NormOp);
  return out;
}
