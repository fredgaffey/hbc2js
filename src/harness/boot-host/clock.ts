// Deterministic boot prelude, slice D1: seeded randomness, one virtual clock
// and the run-loop ordering rules, as JS source fragments that a boot prelude
// can inject later, plus a Node-side reference implementation for tests.
// Nothing here is wired into boot-equiv.ts yet, so no pin moves.
//
// The fragments are ES5-style (var/function) plus Proxy/Reflect, which every
// pinned Hermes VM has. They define these globals-of-the-prelude:
//   __hbcMakePrng, __hbcStreamSeed, __hbcStream   (PRNG_JS)
//   __hbcRealDate, __hbcClock                     (clockPreludeJs)
//   __hbcSched                                    (runLoopJs)
// Hooks the host may define before the fragments run: __hbcOnDiag(msg) reports
// an install problem; __hbcOnCreep(now) is
// called once per turn at the first creep; __hbcRunGuarded(fn, args) wraps
// timer callbacks; __hbcRunRn(rn) runs an RN native timer entry.
import { makePrng } from "../sandbox.ts";

/** Host ToNumber on a delay; non-positive and NaN become 0 (same rule as the JS fragment). */
function delay(ms: unknown): number {
  const d = +(ms as number);
  return d > 0 ? d : 0;
}

export interface DeterminismSettings {
  readonly seed: number; // uint32
  readonly epochMs: number;
  readonly clock: "virtual/1";
}

export const DEFAULT_DETERMINISM: DeterminismSettings = {
  seed: 0,
  epochMs: 1767225600000, // 2026-01-01T00:00:00Z
  clock: "virtual/1",
};

/** `--epoch`: milliseconds since 1970, or an ISO date (deterministic prelude). */
export function parseEpoch(v: string | undefined): number {
  const t = v === undefined ? NaN : /^-?\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`--epoch: not a millisecond count or an ISO date: ${String(v)}`);
  return t;
}

/** Clock reads per macrotask turn before every further read advances 1 ms. */
export const CREEP_AFTER = 10000;

/** Stream indexes: one stream per nondeterminism source. */
export const STREAM_MATH_RANDOM = 0;
export const STREAM_CRYPTO = 1;
export const STREAM_NATIVE_RANDOM = 2;

export function mix32(x: number): number {
  x = (x + 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

export function streamSeed(seed: number, k: number): number {
  return mix32((seed >>> 0) ^ mix32(k + 1));
}

/** A fresh PRNG stream k of a main seed (Node side). */
export function makeStream(seed: number, k: number): () => number {
  return makePrng(streamSeed(seed, k));
}

/** JS copy of makePrng/mix32/streamSeed. Pinned against the TS functions by a
 *  test; deliberately not Function.prototype.toString (toolchain-dependent). */
export const PRNG_JS = `
function __hbcMakePrng(seed) {
  var s0 = ((seed ^ 0x9e3779b9) >>> 0) || 1;
  var s1 = ((seed + 0x85ebca6b) >>> 0) || 2;
  var s2 = ((seed ^ 0xc2b2ae35) >>> 0) || 3;
  var s3 = ((seed + 0x27d4eb2f) >>> 0) || 4;
  return function random() {
    var t = (s1 << 9) >>> 0;
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t;
    s3 = ((s3 << 11) | (s3 >>> 21)) >>> 0;
    var hi = (s0 >>> 5) * 67108864;
    var lo = s1 >>> 6;
    return (hi + lo) / 9007199254740992;
  };
}
function __hbcMix32(x) {
  x = (x + 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}
function __hbcStreamSeed(seed, k) { return __hbcMix32((seed >>> 0) ^ __hbcMix32(k + 1)); }
function __hbcStream(seed, k) { return __hbcMakePrng(__hbcStreamSeed(seed, k)); }
`;

/** Seeds Math.random (stream 0) and installs the virtual clock, the Date
 *  Proxy and performance.now. Requires PRNG_JS first. */
export function clockPreludeJs(s: DeterminismSettings): string {
  return `
(function () {
  var g = globalThis;
  var epoch = ${JSON.stringify(s.epochMs)};
  var now = 0, reads = 0, noted = false;
  var CREEP = ${CREEP_AFTER};
  var rnd = __hbcStream(${s.seed >>> 0}, ${STREAM_MATH_RANDOM});
  Math.random = function random() { return rnd(); };
  function read() {
    reads++;
    if (reads > CREEP) {
      now += 1;
      if (!noted) { noted = true; if (typeof __hbcOnCreep === "function") __hbcOnCreep(now); }
    }
    return now;
  }
  var RealDate = g.Date;
  var dateNow = function now() { return epoch + read(); };
  // an own, writable, configurable, non-enumerable "now" on the real Date: reads,
  // assignments (Date.now = x), defineProperty and descriptors then all agree
  Object.defineProperty(RealDate, "now", { value: dateNow, writable: true, configurable: true, enumerable: false });
  var DateProxy = new Proxy(RealDate, {
    construct: function (t, args, nt) {
      return Reflect.construct(t, args.length === 0 ? [epoch + read()] : args, nt === DateProxy ? t : nt);
    },
    apply: function (t) { return new t(epoch + read()).toString(); }
  });
  RealDate.prototype.constructor = DateProxy;
  g.__hbcRealDate = RealDate;
  g.Date = DateProxy;
  // performance: assign, else define on it, else replace globalThis.performance
  // (frozen/non-extensible), else report a host diagnostic. Never silently real.
  function diag(m) { if (typeof __hbcOnDiag === "function") __hbcOnDiag(m); }
  var perf = g.performance;
  if (perf && typeof perf === "object") {
    try { perf.now = read; } catch (e) {}
    if (perf.now !== read) {
      try { Object.defineProperty(perf, "now", { value: read, writable: true, configurable: true }); } catch (e) {}
    }
    if (perf.now !== read) {
      try {
        var np = Object.create(perf);
        Object.defineProperty(np, "now", { value: read, writable: true, configurable: true, enumerable: true });
        Object.defineProperty(g, "performance", { value: np, writable: true, configurable: true, enumerable: true });
      } catch (e) {}
    }
    if (g.performance.now !== read) diag("performance.now not virtualised");
  } else g.performance = { now: read };
  // only replaced when the host defined it before this prelude ran (D3 orders host globals first)
  if (typeof g.nativePerformanceNow !== "undefined") g.nativePerformanceNow = read;
  g.__hbcClock = {
    read: read,
    now: function () { return now; },
    startTurn: function () { reads = 0; noted = false; },
    advanceTo: function (t) { if (t > now) now = t; }
  };
})();
`;
}

/** The run loop of the design (§2.4), as one scheduler object __hbcSched.
 *  step(horizonMs, maxSteps) returns null (ran something), "drained" or
 *  "step-cap". Requires clockPreludeJs first. */
export function runLoopJs(): string {
  return `
var __hbcSched = (function () {
  var C = __hbcClock, imm = [], timers = [], seq = 0, nextId = 1, steps = 0;
  function guarded(fn, args) {
    if (typeof __hbcRunGuarded === "function") __hbcRunGuarded(fn, args || []);
    else fn.apply(null, args || []);
  }
  function add(fn, rn, ms, every, args) {
    var d = +ms; if (!(d > 0)) d = 0;
    var t = { id: nextId++, seq: ++seq, at: C.now() + d, fn: fn, rn: rn, args: args, every: every, dead: false };
    timers.push(t);
    return t.id;
  }
  function boundary() { return (Math.floor(C.now() / 16) + 1) * 16; }
  function addAt(fn, at, kind) {
    var t = { id: nextId++, seq: ++seq, at: at, fn: fn, rn: null, args: [], every: 0, dead: false, kind: kind };
    timers.push(t);
    return t.id;
  }
  function clear(id) {
    for (var i = 0; i < timers.length; i++) if (timers[i].id === id) timers[i].dead = true;
    for (var j = 0; j < imm.length; j++) if (imm[j].id === id) imm[j].dead = true;
  }
  function step(horizonMs, maxSteps) {
    C.startTurn();
    while (imm.length && imm[0].dead) imm.shift();
    if (imm.length) {
      if (++steps > maxSteps) return "step-cap";
      var e = imm.shift(); guarded(e.fn, e.args); return null;
    }
    var best = null, live = [];
    for (var i = 0; i < timers.length; i++) {
      var t = timers[i];
      if (t.dead) continue;
      live.push(t);
      if (best === null || t.at < best.at || (t.at === best.at && t.seq < best.seq)) best = t;
    }
    timers = live;
    if (best === null || best.at > horizonMs) return "drained";
    if (++steps > maxSteps) return "step-cap";
    C.advanceTo(best.at);
    if (best.every > 0) { best.at = C.now() + best.every; best.seq = ++seq; } else best.dead = true;
    if (best.rn !== null) { if (typeof __hbcRunRn === "function") __hbcRunRn(best.rn); }
    else guarded(best.fn, best.kind === "raf" ? [C.now()] : best.kind === "idle" ? [{ didTimeout: false, timeRemaining: function () { return 50; } }] : best.args);
    return null;
  }
  return {
    now: function () { return C.now(); },
    setTimeout: function (fn, ms) { return add(fn, null, ms, 0, Array.prototype.slice.call(arguments, 2)); },
    setInterval: function (fn, ms) { var d = +ms; return add(fn, null, ms, d > 1 ? d : 1, Array.prototype.slice.call(arguments, 2)); },
    setImmediate: function (fn) { var e = { id: nextId++, fn: fn, args: Array.prototype.slice.call(arguments, 1), dead: false }; imm.push(e); return e.id; },
    requestAnimationFrame: function (fn) { return addAt(fn, boundary(), "raf"); },
    requestIdleCallback: function (fn) { return addAt(fn, boundary(), "idle"); },
    addRn: function (rn, ms, every) { return add(null, rn, ms, every > 0 ? every : 0, []); },
    clear: clear,
    step: step
  };
})();
`;
}

interface RefTimer {
  id: number;
  seq: number;
  at: number;
  fn: (...a: never[]) => void;
  every: number;
  dead: boolean;
  kind: "timer" | "raf" | "idle";
}

/** Node-side reference of the same ordering rules (no creep: it has no JS
 *  clock reads to count). Used by tests to cross-check the JS fragment. */
export class RefLoop {
  private nowMs = 0;
  private seq = 0;
  private steps = 0; // lives as long as the loop, like the JS scheduler's counter
  private nextId = 1;
  private imm: Array<{ id: number; fn: () => void; dead: boolean }> = [];
  private timers: RefTimer[] = [];
  readonly settings: DeterminismSettings;
  constructor(settings: DeterminismSettings) {
    this.settings = settings;
  }
  now(): number {
    return this.nowMs;
  }
  private add(fn: RefTimer["fn"], ms: unknown, every: number, kind: RefTimer["kind"] = "timer", at?: number): number {
    const t: RefTimer = { id: this.nextId++, seq: ++this.seq, at: at ?? this.nowMs + delay(ms), fn, every, dead: false, kind };
    this.timers.push(t);
    return t.id;
  }
  setTimeout(fn: () => void, ms?: unknown): number {
    return this.add(fn, ms, 0);
  }
  setInterval(fn: () => void, ms?: unknown): number {
    const d = +(ms as number);
    return this.add(fn, ms, d > 1 ? d : 1);
  }
  setImmediate(fn: () => void): number {
    const e = { id: this.nextId++, fn, dead: false };
    this.imm.push(e);
    return e.id;
  }
  requestAnimationFrame(fn: () => void): number {
    return this.add(fn, 0, 0, "raf", (Math.floor(this.nowMs / 16) + 1) * 16);
  }
  requestIdleCallback(fn: (d: { didTimeout: boolean; timeRemaining(): number }) => void): number {
    return this.add(fn, 0, 0, "idle", (Math.floor(this.nowMs / 16) + 1) * 16);
  }
  clear(id: number): void {
    for (const t of this.timers) if (t.id === id) t.dead = true;
    for (const e of this.imm) if (e.id === id) e.dead = true;
  }
  /** One turn. Returns null, or "drained" / "step-cap". */
  step(horizonMs = 1e9, maxSteps = 1e5): string | null {
    while (this.imm.length && this.imm[0]!.dead) this.imm.shift();
    if (this.imm.length) {
      if (++this.steps > maxSteps) return "step-cap";
      this.imm.shift()!.fn();
      return null;
    }
    this.timers = this.timers.filter((t) => !t.dead);
    let best: RefTimer | null = null;
    for (const t of this.timers) if (best === null || t.at < best.at || (t.at === best.at && t.seq < best.seq)) best = t;
    if (best === null || best.at > horizonMs) return "drained";
    if (++this.steps > maxSteps) return "step-cap";
    if (best.at > this.nowMs) this.nowMs = best.at;
    if (best.every > 0) {
      best.at = this.nowMs + best.every;
      best.seq = ++this.seq;
    } else best.dead = true;
    if (best.kind === "raf") (best.fn as () => void)();
    else if (best.kind === "idle") (best.fn as (d: unknown) => void)({ didTimeout: false, timeRemaining: () => 50 });
    else best.fn();
    return null;
  }
  runAll(): void {
    while (this.step(1e9, 1e5) === null);
  }
}
