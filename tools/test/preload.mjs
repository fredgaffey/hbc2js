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
import cp from "node:child_process";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";

const DEFAULT_MS = Number(process.env.HBC2JS_SYNC_CHILD_TIMEOUT_MS ?? 180_000);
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
  const rec = { file: ctx?.file ?? testFile, path: ctx?.path ?? [], cmd, argv0, timeoutMs, elapsedMs, slowdown: null };
  const dir = process.env.HBC2JS_RUN_DIR;
  if (dir) { try { appendFileSync(join(dir, "child-timeouts.jsonl"), JSON.stringify(rec) + "\n"); } catch { /* best effort */ } }
}

const isOpts = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function wrapChild(name) {
  const orig = cp[name];
  cp[name] = function (...args) {
    if (DEFAULT_MS <= 0) return orig.apply(this, args);
    // signatures: (cmd, [args], [opts]) / (cmd, [opts]); options is the last object arg.
    const last = args[args.length - 1];
    const given = isOpts(last) ? last : undefined;
    if (given?.timeout !== undefined) return orig.apply(this, args); // explicit: untouched
    const opts = { ...(given ?? {}), timeout: DEFAULT_MS, killSignal: given?.killSignal ?? "SIGKILL" };
    if (given) args[args.length - 1] = opts; else args.push(opts);
    const cmd = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(" ").slice(0, 300);
    const t0 = Date.now();
    const fail = (cause) => {
      const elapsedMs = Date.now() - t0;
      recordTimeout(cmd, String(args[0]), DEFAULT_MS, elapsedMs);
      return new ChildTimeoutError(`${name}: child exceeded the injected ${DEFAULT_MS} ms default timeout: ${cmd}`, { cause, cmd, timeoutMs: DEFAULT_MS, elapsedMs });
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
    return orig.call(this, Factory, ...args, ...rest);
  };
  patched.__hbc2js = true;
  proto.createSubtest = patched;
}

if (!cp.__hbc2jsTimeoutsPatched) {
  for (const n of ["execFileSync", "spawnSync", "execSync"]) wrapChild(n);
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
}
