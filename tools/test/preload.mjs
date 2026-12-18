// Loaded into every test process via `node --import` (see tools/run-tests.mjs; the old name
// tools/test/default-timeouts.mjs re-exports this file for the test:* package.json scripts).
//
// 1. Hang guard. A synchronous child_process call (execFileSync / spawnSync / execSync) without
//    an explicit `timeout` gets a default one (and SIGKILL), so a wedged child (e.g. a hermesc
//    waiting on stdin) fails the test in minutes instead of hanging the gate forever.
//    Override: HBC2JS_SYNC_CHILD_TIMEOUT_MS (0 disables).
// 2. Distinguishable child timeouts (spec-test-speed §3.6.1). When a timeout that THIS preload
//    injected fires, the call throws ChildTimeoutError (code ERR_HBC2JS_CHILD_TIMEOUT) instead of
//    spawnSync's silent {status: null, signal: "SIGKILL"} (execFileSync/execSync: the ETIMEDOUT
//    error becomes `cause`), and a record is appended to $HBC2JS_RUN_DIR/child-timeouts.jsonl
//    naming the test that was running. Explicit timeouts keep the plain node behaviour.
// 3. Test context. Every test / suite body runs inside an AsyncLocalStorage holding {file, path}
//    (path = titles from the top level down), so a child timeout is recorded against the exact
//    test that was running.
// 4. Load-aware budgets (§3.6.2, L2). Under tools/run-tests.mjs ($HBC2JS_SLOWDOWN_FILE set) every
//    top-level test without its own `timeout` gets T = clamp(3 × p95u × calibQuiet × ŝ_now, 60 s,
//    ceil) from $HBC2JS_BASELINES_FILE (600 s × ŝ_now without a baseline), ŝ_now read when the test
//    starts; the child default becomes min(180 s × ŝ_at_spawn, 900 s). HBC2JS_TEST_BUDGETS=off
//    restores the fixed numbers.
// 5. RSS (§3.6.6). With $HBC2JS_RUN_DIR set, each top-level test appends {kind: "test", file, path,
//    startMaxRssMB, maxRssMB, rssEndMB, timeoutMs} to rss.jsonl; children spawned inside a test get
//    HBC2JS_TEST_FILE / HBC2JS_TEST_PATH, and a node child (which loads this preload through the
//    runner's NODE_OPTIONS) appends {kind: "child", file, path, maxRssMB, argv0} at exit.
import cp from "node:child_process";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative, resolve } from "node:path";
import { budgetsOn, ceilMsFromEnv, childTimeoutMs, readBaselines, testKey, testTimeoutMs } from "./budgets.mjs";
import { calibQuietFromEnv, currentSlowdown } from "./calib.mjs";

const fixedMs = process.env.HBC2JS_SYNC_CHILD_TIMEOUT_MS;
const DEFAULT_MS = fixedMs !== undefined && fixedMs !== "" ? Number(fixedMs) : 180_000;
const scaled = () => budgetsOn() && !!process.env.HBC2JS_SLOWDOWN_FILE;
/** The injected child timeout: fixed when HBC2JS_SYNC_CHILD_TIMEOUT_MS is set or budgets are off. */
function childDefaultMs() {
  if ((fixedMs !== undefined && fixedMs !== "") || !scaled()) return DEFAULT_MS;
  return childTimeoutMs(currentSlowdown());
}
const MiB = (kb) => Math.round(kb / 1024);
function appendRss(rec) {
  const dir = process.env.HBC2JS_RUN_DIR;
  if (dir) { try { appendFileSync(join(dir, "rss.jsonl"), JSON.stringify(rec) + "\n"); } catch { /* best effort */ } }
}
/** Env for a child spawned inside a test: names the test so the child's RSS is attributed to it. */
function childEnv(env) {
  const ctx = als.getStore();
  if (!ctx || !process.env.HBC2JS_RUN_DIR) return env;
  return { ...(env ?? process.env), HBC2JS_TEST_FILE: ctx.file ? relative(process.cwd(), ctx.file) : "", HBC2JS_TEST_PATH: JSON.stringify(ctx.path ?? []) };
}
export const CHILD_TIMEOUT_CODE = "ERR_HBC2JS_CHILD_TIMEOUT";

export class ChildTimeoutError extends Error {
  constructor(message, { cause, cmd, timeoutMs, elapsedMs } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ChildTimeoutError";
    this.code = CHILD_TIMEOUT_CODE;
    this.cmd = cmd;
    this.timeoutMs = timeoutMs;
    this.elapsedMs = elapsedMs;
  }
}

const als = new AsyncLocalStorage();
const testFile = process.argv[1] ? resolve(process.argv[1]) : null;
/** The test currently running in this async context: {file, path} or undefined. */
export function currentTest() { return als.getStore(); }

function recordTimeout(cmd, argv0, timeoutMs, elapsedMs) {
  const ctx = als.getStore();
  const rec = { file: ctx?.file ?? testFile, path: ctx?.path ?? [], cmd, argv0, timeoutMs, elapsedMs, slowdown: currentSlowdown() };
  const dir = process.env.HBC2JS_RUN_DIR;
  if (dir) { try { appendFileSync(join(dir, "child-timeouts.jsonl"), JSON.stringify(rec) + "\n"); } catch { /* best effort */ } }
}

const isOpts = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function wrapChild(name) {
  const orig = cp[name];
  cp[name] = function (...args) {
    // signatures: (cmd, [args], [opts]) / (cmd, [opts]); options is the last object arg.
    const last = args[args.length - 1];
    const given = isOpts(last) ? last : undefined;
    const ms = childDefaultMs();
    const env = childEnv(given?.env);
    if (ms <= 0 || given?.timeout !== undefined) { // explicit (or disabled): timeout untouched
      if (env !== given?.env) { if (given) args[args.length - 1] = { ...given, env }; else args.push({ env }); }
      return orig.apply(this, args);
    }
    const opts = { ...(given ?? {}), timeout: ms, killSignal: given?.killSignal ?? "SIGKILL", ...(env ? { env } : {}) };
    if (given) args[args.length - 1] = opts; else args.push(opts);
    const cmd = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(" ").slice(0, 300);
    const t0 = Date.now();
    const fail = (cause) => {
      const elapsedMs = Date.now() - t0;
      recordTimeout(cmd, String(args[0]), ms, elapsedMs);
      return new ChildTimeoutError(`${name}: child exceeded the injected ${ms} ms default timeout: ${cmd}`, { cause, cmd, timeoutMs: ms, elapsedMs });
    };
    if (name === "spawnSync") {
      const r = orig.apply(this, args);
      if (r.error?.code === "ETIMEDOUT") throw fail(r.error);
      return r;
    }
    try { return orig.apply(this, args); } catch (e) {
      if (e?.code === "ETIMEDOUT") throw fail(e);
      throw e;
    }
  };
}

// Async spawners only gain the HBC2JS_TEST_* env (no timeout: they are not hang-prone the same way).
function wrapAsyncEnv(name) {
  const orig = cp[name];
  cp[name] = function (...args) {
    if (!als.getStore() || !process.env.HBC2JS_RUN_DIR) return orig.apply(this, args);
    const oi = args.findLastIndex((a, i) => i > 0 && isOpts(a));
    if (oi >= 0) args[oi] = { ...args[oi], env: childEnv(args[oi].env) };
    else {
      const fi = args.findIndex((a) => typeof a === "function");
      if (fi >= 0) args.splice(fi, 0, { env: childEnv(undefined) }); else args.push({ env: childEnv(undefined) });
    }
    return orig.apply(this, args);
  };
}

// Per-test timeouts (L2): read lazily once per process.
let baselines;
const baselineFor = (title) => {
  baselines ??= process.env.HBC2JS_BASELINES_FILE ? readBaselines(process.env.HBC2JS_BASELINES_FILE) : { tests: {} };
  return baselines.tests?.[testKey(relative(process.cwd(), testFile ?? ""), title)]?.p95u ?? null;
};
/** node's own createSubtest normalisation: (name, fn) / (name, opts, fn) / (opts, fn) / (fn). */
function optionsOf(name, options) {
  if (typeof name === "function") return {};
  if (name !== null && typeof name === "object") return name;
  return options !== null && typeof options === "object" ? options : {};
}
function instrumentTopLevel(t, name, options) {
  if (!t || typeof t.run !== "function") return;
  const explicit = optionsOf(name, options).timeout;
  const title = t.name;
  let startMax = null, injected = null;
  const run = t.run;
  t.run = function (...a) {
    startMax = MiB(process.resourceUsage().maxRSS);
    if (explicit === undefined && scaled()) {
      injected = testTimeoutMs({ p95u: baselineFor(title), calibQuiet: calibQuietFromEnv(), s: currentSlowdown() ?? 1, ceilMs: ceilMsFromEnv() });
      this.timeout = injected;
    }
    return run.apply(this, a);
  };
  if (!process.env.HBC2JS_RUN_DIR || typeof t.postRun !== "function") return;
  const postRun = t.postRun;
  t.postRun = function (...a) {
    appendRss({ kind: "test", file: testFile ? relative(process.cwd(), testFile) : null, path: [title], startMaxRssMB: startMax,
      maxRssMB: MiB(process.resourceUsage().maxRSS), rssEndMB: Math.round(process.memoryUsage.rss() / 1048576),
      timeoutMs: explicit ?? injected });
    return postRun.apply(this, a);
  };
}

// Test context without wrapping test()/it(): a wrapper would become the "caller" node records as
// the test's location, so every event would report the preload as its file. Instead an init hook
// catches the first Test async resource, patches Test.prototype.createSubtest (used by test, it,
// describe, t.test and the default export alike) and disables itself.
function nameOf(name, fn) { return typeof name === "string" ? name : (fn?.name || "<anonymous>"); }
function pathOf(t) {
  const out = [];
  for (let x = t; x && x.parent; x = x.parent) out.unshift(x.name);
  return out;
}
function bindBody(fn, store) {
  const body = function (...a) { return als.run(store, () => fn.apply(this, a)); };
  Object.defineProperty(body, "length", { value: fn.length }); // node uses arity for done-callbacks
  Object.defineProperty(body, "name", { value: fn.name }); // node titles test(fn) / test({opts}, fn) by fn.name
  return body;
}
function patchTestPrototype(res) {
  let proto = Object.getPrototypeOf(res);
  while (proto && !Object.prototype.hasOwnProperty.call(proto, "createSubtest")) proto = Object.getPrototypeOf(proto);
  if (!proto || proto.createSubtest.__hbc2js) return;
  const orig = proto.createSubtest;
  const patched = function (Factory, name, options, fn, ...rest) {
    const args = [name, options, fn];
    const i = args.findLastIndex((x) => typeof x === "function");
    if (i >= 0) {
      const f = args[i];
      args[i] = bindBody(f, { file: testFile, path: [...pathOf(this), nameOf(name, f)] });
    }
    const t = orig.call(this, Factory, ...args, ...rest);
    if (!this.parent) { try { instrumentTopLevel(t, name, options); } catch { /* node internals changed */ } }
    return t;
  };
  patched.__hbc2js = true;
  proto.createSubtest = patched;
}

if (!cp.__hbc2jsTimeoutsPatched) {
  for (const n of ["execFileSync", "spawnSync", "execSync"]) wrapChild(n);
  for (const n of ["spawn", "execFile", "exec", "fork"]) wrapAsyncEnv(n);
  cp.__hbc2jsTimeoutsPatched = true;
  syncBuiltinESMExports();
  const hook = createHook({
    init(_id, type, _trigger, res) {
      if (type !== "Test") return;
      hook.disable();
      try { patchTestPrototype(res); } catch { /* node internals changed: no context, records get path [] */ }
    },
  });
  // Only in node --test file processes (NODE_TEST_CONTEXT is set there); a non-test process never
  // creates a Test, and an enabled init hook would cost it promise-hook overhead for its lifetime.
  if (process.env.NODE_TEST_CONTEXT) hook.enable();
  // A child spawned inside a test (HBC2JS_TEST_FILE set by the spawn wrapper) records its own peak.
  if (process.env.HBC2JS_TEST_FILE !== undefined && process.env.HBC2JS_RUN_DIR) {
    process.on("exit", () => {
      let path = [];
      try { path = JSON.parse(process.env.HBC2JS_TEST_PATH || "[]"); } catch { /* malformed */ }
      const f = process.env.HBC2JS_TEST_FILE;
      appendRss({ kind: "child", file: f || null, path, maxRssMB: MiB(process.resourceUsage().maxRSS), argv0: process.argv[1] ?? process.argv0 });
    });
  }
}
