// Fans export's per-module readable rendering (`renderReadableOutcome`) out
// over worker threads. Rendering one module is independent of every other
// (the emit layout and pass caches are per-analysis and read-only), so a
// worker's own fresh analysis renders a module byte-for-byte as the main
// thread's would; results are keyed by module id and consumed in the
// original module order, so the tree is independent of the worker count
// (guarded by tests/gate/export/export-workers.test.ts). Work is handed out
// in small batches on demand, so one expensive module does not stall a
// whole pre-assigned slice.
import { serialize, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { cpus, totalmem } from "node:os";
import { Worker } from "node:worker_threads";
import { resolveWorkerCount } from "../parallel/pool.ts";
import type { ModuleAnalysis } from "../cfg/types.ts";
import { envGraphToTransfer } from "../cfg/env-graph.ts";
import { emitLayoutTransfer } from "../emit/index.ts";
import { siblingWorkerPath } from "../util/worker-path.ts";
import type { ReadableOutcome, ReadableRenderOptions } from "./tiers.ts";
import type { SubtreeJob } from "../emit/index.ts";

export type RenderJob = Omit<ReadableRenderOptions, "analysis" | "store"> & {
  /** Relative cost estimate (the module's flat text length): jobs are handed
   *  out most expensive first, so one huge module starts at once instead of
   *  last and the pool does not idle behind it. Ordering never reaches the
   *  output -- results are keyed by module id. */
  readonly cost: number;
};

/** One unit of worker work: a whole module; one nested function's subtree
 *  of a module split across workers (spec 29 §12); or the assembly of such
 *  a module from its subtrees' results (`v8.serialize`d `SubtreeResult`s,
 *  passed through the main thread unopened). */
export type RenderTask =
  | { readonly kind: "module"; readonly job: RenderJob }
  | { readonly kind: "subtree"; readonly job: RenderJob; readonly sub: SubtreeJob }
  | { readonly kind: "assemble"; readonly job: RenderJob; readonly results: readonly Uint8Array[] };

export interface RenderWorkerData {
  /** The bundle bytes, in a SharedArrayBuffer (one copy for every worker). */
  readonly bytes: SharedArrayBuffer;
  /** `v8.serialize({ envGraph, layout })` of the main analysis's env graph
   *  and emit layout, shared: both are whole-bundle (the env graph is minutes
   *  on a ~100k-function bundle; the layout reads the CFG of every
   *  env-owning function), so they are computed once on the main thread and
   *  every worker deserializes them instead. One `serialize` call keeps the
   *  objects the two share shared. */
  readonly envGraph: SharedArrayBuffer;
}

function toShared(bytes: Uint8Array): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(bytes.byteLength);
  new Uint8Array(sab).set(bytes);
  return sab;
}

/** One worker's heap after a batch (its own isolate, `v8.getHeapStatistics`,
 *  external memory included): `used` is live-ish, `total` what V8 holds. */
export interface WorkerHeap {
  readonly used: number;
  readonly total: number;
}

export type RenderWorkerReply =
  | {
      readonly ok: true;
      readonly results: readonly { readonly moduleId: number; readonly outcome: ReadableOutcome }[];
      /** One per subtree task, in task order; `data` null when it threw. */
      readonly subtrees: readonly { readonly moduleId: number; readonly data: Uint8Array | null }[];
      readonly heap: WorkerHeap;
    }
  | { readonly ok: false; readonly error: { readonly message: string; readonly stack?: string } };

/** Below this many functions the pool's per-worker setup (a parse plus a
 *  decode of every function) costs about what it saves; render serially. */
export const POOL_MIN_FUNCTIONS = 8000;
/** First guess at one worker's footprint per byte of bundle, before any
 *  worker has reported (deb, 2026-11-24, workers dropping their per-module
 *  caches: see spec 29 section 12). Only the starting count uses it; the pool
 *  then sizes itself from what the workers measure (`WorkerHeap`). */
const WORKER_BYTES_PER_BUNDLE_BYTE = 100;
const WORKER_MIN_BYTES = 256 * 2 ** 20;
/** Native (non-heap) memory per worker on top of its V8 heap: thread stack,
 *  code space, the deserialized env-graph buffers' malloc slack. */
const WORKER_NATIVE_BYTES = 96 * 2 ** 20;
/** Share of physical memory the whole export (main thread included) may
 *  take at defaults. */
const MEMORY_SHARE = 0.5;
const DEFAULT_MAX_WORKERS = 12;
/** The per-worker old-generation bound the pool sets: the worker's share of
 *  the budget, within these. More than ~1 GB buys no speed (deb, 15.5k-
 *  function app, 12 workers: 512 MB 32 s, 768 MB 29 s, 1.1 GB 31 s; noisy)
 *  and only lets garbage pile up. */
const WORKER_MIN_HEAP_MB = 512;
const WORKER_MAX_HEAP_MB = 1024;
/** A bound below this many bytes per bundle byte makes a bigger bundle's
 *  large modules run out of heap and be redone (deb, 39k-function / 16 MB
 *  app at 1 GB: render 81 s against 57 s unbounded), so the bound never
 *  goes under it. */
const WORKER_HEAP_BYTES_PER_BUNDLE_BYTE = 120;

/** The old-generation bound for one worker with `share` bytes of budget. */
export function heapBoundMb(share: number, bundleBytes: number): number {
  const floor = Math.max(WORKER_MIN_HEAP_MB, Math.ceil((bundleBytes * WORKER_HEAP_BYTES_PER_BUNDLE_BYTE) / 2 ** 20));
  return Math.max(floor, Math.min(WORKER_MAX_HEAP_MB, Math.floor(share / 2 ** 20)));
}

export interface RenderWorkerPlan {
  /** Workers to start with. */
  readonly count: number;
  /** Why the default was lowered, for the progress line; null when not. */
  readonly limitedBy: "small-bundle" | "memory" | null;
  /** Bytes the workers may take together, or null for an explicit count
   *  (used as given, never resized). */
  readonly budget: number | null;
  /** Never more workers than this, however much memory there is. */
  readonly max: number;
  /** The main isolate's heap (`mainHeld()`) when `budget` was set, so the
   *  pool can credit what the main thread releases while it renders
   *  (`liveBudget`); absent for a plan without a budget. */
  readonly mainHeld?: number;
}

/** What the main isolate itself holds (V8 heap plus external memory); the
 *  workers' isolates are not counted, unlike the process-wide RSS. */
export function mainHeld(): number {
  const m = process.memoryUsage();
  return m.heapTotal + m.external;
}

/** The pool's budget now. The plan's budget subtracted the main thread's
 *  RSS at plan time, but on the largest bundles the main thread keeps
 *  returning the split phase's heap for minutes after (deb, the largest
 *  corpus bundle: 8.3 GB at plan, 1.8 GB by the end), so a budget fixed at
 *  the plan held the pool to 2-3 workers. Two lower bounds on what it has
 *  given back are credited, the larger (they overlap, never add): its own
 *  isolate's heap released since the plan, and `rssReleased`, how far the
 *  process RSS has fallen below where it stood when the pool started --
 *  the workers only add to RSS, so that drop is the main thread's alone.
 *  Most of the release is the latter (deb: main heap 1.85 GB at plan
 *  against 8.3 GB RSS, RSS 3.9 GB under the pool's start with four
 *  workers live). A main thread that grew is not debited (the reported
 *  worker heaps and RSS growth already see it). */
export function liveBudget(budget: number, heldAtPlan: number | undefined, heldNow: number, rssReleased = 0): number {
  const heap = heldAtPlan === undefined ? 0 : heldAtPlan - heldNow;
  return budget + Math.max(0, heap, rssReleased);
}

/** One worker's expected footprint before any has reported. */
export function initialWorkerEstimate(bundleBytes: number): number {
  return Math.max(WORKER_MIN_BYTES, bundleBytes * WORKER_BYTES_PER_BUNDLE_BYTE) + WORKER_NATIVE_BYTES;
}

/** The render worker plan for one export. An explicit count (`--workers`
 *  via `ExportOptions.workers`, or `HBC2JS_WORKERS`) is used as given;
 *  otherwise cpus - 2 (at most 12), 1 for a small bundle, and the pool
 *  keeps the workers within a memory budget: half of physical memory less
 *  what the main thread already holds. The starting count comes from a
 *  per-byte estimate; `renderModulesInPool` then resizes against the heap
 *  the workers report. The tree never depends on the count. */
export function planRenderWorkers(
  explicit: number | undefined,
  functionCount: number,
  bundleBytes: number,
  mem: { readonly total: number; readonly mainRss: number; readonly cpus: number; readonly mainHeld?: number } = { total: totalmem(), mainRss: process.memoryUsage().rss, cpus: cpus().length, mainHeld: mainHeld() },
): RenderWorkerPlan {
  const env = process.env.HBC2JS_WORKERS;
  if (explicit !== undefined || (env !== undefined && env.trim().length > 0)) {
    const n = resolveWorkerCount(explicit);
    return { count: n, limitedBy: null, budget: null, max: n };
  }
  // Past ~12 workers the render phase stops shrinking (13.8k-function app on
  // a 32-core box: 16 workers 10 s, 30 workers 11 s) while memory keeps growing.
  const wanted = Math.max(1, Math.min(DEFAULT_MAX_WORKERS, mem.cpus - 2));
  if (functionCount < POOL_MIN_FUNCTIONS) return { count: 1, limitedBy: "small-bundle", budget: null, max: 1 };
  const budget = Math.max(0, mem.total * MEMORY_SHARE - mem.mainRss);
  const byMemory = Math.max(1, Math.floor(budget / initialWorkerEstimate(bundleBytes)));
  const held = mem.mainHeld === undefined ? {} : { mainHeld: mem.mainHeld };
  return byMemory < wanted ? { count: byMemory, limitedBy: "memory", budget, max: wanted, ...held } : { count: wanted, limitedBy: null, budget, max: wanted, ...held };
}

export interface PoolStats {
  /** Most workers alive at once. */
  peakWorkers: number;
  /** Largest heap any worker reported (`WorkerHeap.total`), bytes. */
  peakWorkerHeap: number;
}

/** Everything whole-bundle the workers need, in shared buffers. Afterwards
 *  the caller's own per-function caches (every function, from the split)
 *  are dead weight, so they are dropped (rebuilt on demand if the caller
 *  renders again) and, when the runtime allows, collected at once -- so the
 *  main thread's RSS the plan subtracts is what it really keeps. */
export function shareForRenderWorkers(bytes: Uint8Array, analysis: ModuleAnalysis): RenderWorkerData {
  const data: RenderWorkerData = { bytes: toShared(bytes), envGraph: toShared(serialize({ envGraph: envGraphToTransfer(analysis.envGraph), layout: emitLayoutTransfer(analysis) })) };
  analysis.releaseCaches?.();
  collectGarbage();
  return data;
}

/** A full GC on this thread, via V8's `gc` extension (enabled for this
 *  call only if the process was not started with --expose-gc). */
function collectGarbage(): void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === "function") {
    g();
    return;
  }
  try {
    setFlagsFromString("--expose-gc");
    (runInNewContext("gc") as () => void)();
  } catch {
    // Best effort: without it the plan just sees a larger main thread.
  }
}

/** What the live workers take, for the pool's grow/retire decisions: the
 *  larger of their reported heaps (plus native overhead) and what the
 *  process's RSS has grown by since the pool started. A worker's RSS is
 *  well above its reported V8 heap (its own parse of the bundle, code
 *  space, malloc slack), so the reported sum alone lets the pool grow
 *  past physical memory. Used to decide growth only. */
export function poolFootprint(reported: number, rssGrowth: number): number {
  return Math.max(reported, rssGrowth);
}

/** `HBC2JS_RENDER_TRACE=1`: also one stderr line per pool decision. */
const POOL_TRACE = process.env.HBC2JS_RENDER_TRACE === "1";
const mb = (n: number): number => Math.round(n / 2 ** 20);

const WORKER_SCRIPT = siblingWorkerPath("render-worker", import.meta.url);
const BATCH = 4;

/** Renders every job across the plan's workers. Rejects (after tearing
 *  every worker down) on any worker error -- never a partial result. With a
 *  memory budget (`plan.budget`), the pool's footprint is re-measured on
 *  every reply (each live worker's last reported heap plus native
 *  overhead): a worker is retired between batches while the pool is over
 *  budget, and one more is started while another of the largest seen still
 *  fits (up to `plan.max`) and enough work is left to repay its setup. */
export async function renderModulesInPool(
  data: RenderWorkerData,
  jobs: readonly RenderJob[],
  plan: Pick<RenderWorkerPlan, "count" | "budget" | "max" | "mainHeld">,
  /** After every worker reply: modules done so far, function-level jobs
   *  done so far, and the modules this reply finished (for checkpointing). */
  onProgress?: (done: number, subtreesDone: number, finished: readonly { readonly moduleId: number; readonly outcome: ReadableOutcome }[]) => void,
  stats: PoolStats = { peakWorkers: 0, peakWorkerHeap: 0 },
  /** Modules rendered across workers at function granularity: their
   *  subtree jobs go out first; once a module's are all back its assembly
   *  goes out ahead of everything else. A job listed here is not also
   *  rendered whole. */
  splits: ReadonlyMap<number, readonly SubtreeJob[]> = new Map(),
): Promise<Map<number, ReadableOutcome>> {
  const results = new Map<number, ReadableOutcome>();
  const bytesLength = data.bytes.byteLength;
  // With a memory budget, each worker's old generation is bounded to its
  // share (within WORKER_MIN_HEAP_MB..WORKER_MAX_HEAP_MB; `HBC2JS_WORKER_HEAP_MB` overrides): a worker's live heap is small (deb,
  // 15.5k-function app: under 500 MB after a GC) but V8 lets garbage pile
  // up to the limit it is given, and that, not live data, was the pool's
  // RSS. A module that needs more is redone without the bound (below).
  const envLimit = Number.parseInt(process.env.HBC2JS_WORKER_HEAP_MB ?? "", 10);
  const startCount = Math.max(1, Math.min(plan.count, Math.ceil(jobs.length / BATCH) + [...splits.values()].reduce((n, l) => n + l.length, 0)));
  const heapLimitMb = Number.isFinite(envLimit) && envLimit > 0 ? envLimit : plan.budget !== null ? heapBoundMb(plan.budget / startCount - WORKER_NATIVE_BYTES, bytesLength) : null;
  // The heap bound is a per-worker safety limit, not a footprint: a 45 MB
  // bundle's floor (`WORKER_HEAP_BYTES_PER_BUNDLE_BYTE`) is 5 GB where its
  // workers settle near 2 GB, so capping the live count by it held that app
  // to one or two workers. The bound caps the start; growth past it is
  // decided by the footprint the workers really have (`poolFootprint`).
  const maxLive = plan.max;
  const rssAtStart = process.memoryUsage().rss;
  let rssLow = rssAtStart;
  const count = Math.min(startCount, maxLive);
  const workers: Worker[] = [];
  let live = 0;
  let done = 0;
  let subtreesDone = 0;
  const queue: RenderTask[] = [];
  const pendingParts = new Map<number, { left: number; parts: Uint8Array[]; job: RenderJob }>();
  for (const job of jobs) {
    const subs = splits.get(job.moduleId);
    if (subs === undefined || subs.length === 0) continue;
    pendingParts.set(job.moduleId, { left: subs.length, parts: [], job });
    for (const sub of subs) queue.push({ kind: "subtree", job, sub });
  }
  queue.push(...jobs.filter((j) => !pendingParts.has(j.moduleId)).sort((a, b) => b.cost - a.cost || a.moduleId - b.moduleId).map((job): RenderTask => ({ kind: "module", job })));
  const solo = (t: RenderTask): boolean => t.kind !== "module" || t.job.cost > 50_000;
  try {
    await new Promise<void>((resolve, reject) => {
      if (jobs.length === 0) {
        resolve();
        return;
      }
      let settled = false;
      let busy = 0;
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const finishIfDone = (): void => {
        if (!settled && queue.length === 0 && busy === 0) {
          settled = true;
          resolve();
        }
      };
      const feed = (w: Worker): void => {
        if (settled) return;
        if (queue.length === 0) {
          finishIfDone();
          return;
        }
        // Expensive jobs go out one at a time, the long tail in batches.
        const batch: RenderTask[] = [queue.shift()!];
        if (!solo(batch[0]!)) while (batch.length < BATCH && queue.length > 0 && !solo(queue[0]!)) batch.push(queue.shift()!);
        busy++;
        inflight.set(w, batch);
        w.postMessage(batch);
      };
      const retired = new Set<Worker>();
      const unlimited = new Set<Worker>();
      const heapOf = new Map<Worker, number>();
      const inflight = new Map<Worker, readonly RenderTask[]>();
      const spawn = (limited = heapLimitMb !== null): Worker => {
        const w = new Worker(WORKER_SCRIPT, { workerData: data, ...(limited && heapLimitMb !== null ? { resourceLimits: { maxOldGenerationSizeMb: heapLimitMb } } : {}) });
        if (!limited) unlimited.add(w);
        workers.push(w);
        live++;
        stats.peakWorkers = Math.max(stats.peakWorkers, live);
        w.on("message", (msg: RenderWorkerReply) => {
          busy--;
          inflight.delete(w);
          if (!msg.ok) {
            fail(new Error(`hbc2js export: render worker failed: ${msg.error.message}${msg.error.stack ? `\n${msg.error.stack}` : ""}`));
            return;
          }
          for (const r of msg.results) results.set(r.moduleId, r.outcome);
          done += msg.results.length;
          subtreesDone += msg.subtrees.length;
          for (const st of msg.subtrees) {
            const p = pendingParts.get(st.moduleId)!;
            if (st.data !== null) p.parts.push(st.data);
            if (--p.left === 0) {
              pendingParts.delete(st.moduleId);
              queue.unshift({ kind: "assemble", job: p.job, results: p.parts });
            }
          }
          onProgress?.(done, subtreesDone, msg.results);
          stats.peakWorkerHeap = Math.max(stats.peakWorkerHeap, msg.heap.total);
          heapOf.set(w, msg.heap.total);
          if (plan.budget !== null && !settled) {
            const held = mainHeld();
            const rssNow = process.memoryUsage().rss;
            rssLow = Math.min(rssLow, rssNow);
            const budget = liveBudget(plan.budget, plan.mainHeld, held, rssAtStart - rssLow);
            // The pool's footprint now: each live worker's last report (one
            // not yet reported counts as the largest seen), plus native.
            let reported = 0;
            for (const x of workers) if (!retired.has(x)) reported += (heapOf.get(x) ?? stats.peakWorkerHeap) + WORKER_NATIVE_BYTES;
            // The RSS growth gets the credit added back: what main released
            // already lowered it, so without that the growth test would
            // count the release twice (it reduces to: process RSS plus one
            // more worker within the plan's whole-export share).
            const footprint = poolFootprint(reported, rssNow - rssAtStart + (budget - plan.budget));
            // Retiring goes by the reports alone: RSS is a high-water mark
            // that a retired worker's exit does not promptly lower.
            if (POOL_TRACE) process.stderr.write(`hbc2js pool-trace: live ${live} reported ${mb(reported)} MB rss-growth ${mb(rssNow - rssAtStart)} MB budget ${mb(budget)} MB (plan ${mb(plan.budget)}, main held ${mb(held)}, rss released ${mb(rssAtStart - rssLow)}) queue ${queue.length}\n`);
            if (reported > budget && live > 1 && queue.length > 0) {
              // Over budget: retire this (now idle) worker; the rest carry on.
              retired.add(w);
              live--;
              void w.terminate().catch(() => undefined);
              finishIfDone();
              return;
            }
            const left = queue.length;
            const perWorker = Math.max(stats.peakWorkerHeap + WORKER_NATIVE_BYTES, footprint / live);
            if (live < maxLive && footprint + perWorker <= budget && left > live * BATCH * 4) feed(spawn());
          }
          feed(w);
        });
        w.once("error", (err) => {
          const batch = inflight.get(w);
          if ((err as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY" && !unlimited.has(w) && batch !== undefined && !settled) {
            // A module bigger than the per-worker heap bound: redo its batch
            // on a worker without the bound (which then carries on with
            // the rest), instead of failing the export.
            retired.add(w);
            live--;
            const nw = spawn(false);
            inflight.set(nw, batch);
            nw.postMessage(batch);
            return;
          }
          fail(err);
        });
        w.once("exit", (code) => {
          if (!settled && !retired.has(w)) fail(new Error(`hbc2js export: render worker exited early with code ${code}`));
        });
        return w;
      };
      for (let i = 0; i < count; i++) spawn();
      for (const w of [...workers]) feed(w);
    });
  } finally {
    await Promise.all(workers.map((w) => w.terminate().catch(() => undefined)));
  }
  return results;
}
