import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createContext, runInContext } from "node:vm";
import { repoRoot } from "../../support/paths.ts";
import { HELPERS, helperPrelude } from "../../../src/runtime/helpers.ts";

/**
 * Evaluate the prelude for `names` (plus their deps) in a fresh scope and hand
 * back live accessors — `__hbc_delegated` is a mutable `var`, so a snapshot
 * would not see `__hbc_b_generatorSetDelegated` write to it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function load(...names: string[]): Record<string, any> {
  const { code, names: all } = helperPrelude(names);
  const getters = all.map((n) => `get ${n}() { return ${n}; }`).join(", ");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(`"use strict";\n${code}\nreturn { ${getters} };`)() as Record<string, unknown> as Record<string, never>;
}

// --- DeclareGlobalVar (q5-declglobal-1214) --------------------------------
// Run in a child node process, not node:vm: the vm global interceptor cannot
// preventExtensions and is the thing under test only in the harness sandbox
// case below. The helper is installed first (as the prelude is), then the
// program poisons the realm, then declares.
function declareRun(program: string): string {
  const src = `${helperPrelude(["__hbc_declareGlobal"]).code}\n${program}`;
  const r = spawnSync(process.execPath, ["-e", src], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("review-M4-H3: __hbc_declareGlobal defines a non-configurable binding without an inherited setter, a planted `get`, or a patched defineProperty", () => {
  const out = declareRun(`var log = [];
    Object.defineProperty(Object.prototype, "z", { set: function () { log.push("set"); throw new Error("setter ran"); }, configurable: true });
    Object.prototype.get = function () { log.push("get"); };
    Object.prototype.value = 42;
    var realDp = Object.defineProperty, realGopd = Object.getOwnPropertyDescriptor;
    Object.defineProperty = function () { log.push("patched"); throw new Error("patched defineProperty"); };
    Object.getOwnPropertyDescriptor = function () { log.push("patched gopd"); };
    __hbc_declareGlobal("z");
    var d = Reflect.getOwnPropertyDescriptor(globalThis, "z");
    delete Object.prototype.get; delete Object.prototype.value; delete Object.prototype.z; Object.defineProperty = realDp; Object.getOwnPropertyDescriptor = realGopd; // node's console needs a clean realm
    console.log(JSON.stringify([log, Reflect.ownKeys(d).indexOf("value") >= 0, d.value === undefined, d.writable, d.enumerable, d.configurable, delete globalThis.z]));`);
  assert.equal(out, JSON.stringify([[], true, true, true, true, false, false]));
});

test("review-M4-H3: __hbc_declareGlobal keeps an existing value, makes a configurable global non-configurable + enumerable, leaves a non-configurable one (VM, constructs/1302)", () => {
  const out = declareRun(`Object.defineProperty(globalThis, "h", { value: 7, writable: false, enumerable: false, configurable: true });
    Object.defineProperty(globalThis, "k", { value: 8, writable: false, enumerable: false, configurable: false });
    Object.defineProperty(globalThis, "a", { get: function () { return 9; }, enumerable: false, configurable: true });
    __hbc_declareGlobal("h"); __hbc_declareGlobal("k"); __hbc_declareGlobal("a");
    var r = [];
    for (var n of ["h", "k", "a"]) { var d = Object.getOwnPropertyDescriptor(globalThis, n); r.push(d.value, d.writable, d.enumerable, d.configurable); }
    console.log(JSON.stringify(r));`);
  assert.equal(out, JSON.stringify([7, true, true, false, 8, false, false, false, null, true, true, false]));
});

test("review-M4-H3: __hbc_declareGlobal throws a TypeError on a non-extensible global when the name is absent", () => {
  const out = declareRun(`Object.preventExtensions(globalThis); try { __hbc_declareGlobal("w"); console.log("no throw"); } catch (e) { console.log(e.constructor.name); }`);
  assert.equal(out, "TypeError");
});

test("review-M4-H3: __hbc_declareGlobal works on a node:vm context global (the harness sandbox)", () => {
  const ctx = createContext(Object.create(null));
  const r = runInContext(`${helperPrelude(["__hbc_declareGlobal"]).code}
    globalThis.p = 1; __hbc_declareGlobal("p"); __hbc_declareGlobal("q");
    var dp = Object.getOwnPropertyDescriptor(globalThis, "p"), dq = Object.getOwnPropertyDescriptor(globalThis, "q");
    JSON.stringify([dp.value, dp.writable, dp.configurable, dq.value === undefined, dq.writable, dq.enumerable, dq.configurable, delete globalThis.q]);`, ctx);
  assert.equal(r, JSON.stringify([1, true, false, true, true, true, false, false]));
});

test("review-M4-H3: __hbc_defineOwn defines an own data property: no inherited setter, no planted `get`/`value`, no patched defineProperty (findings row 18)", () => {
  const src = `${helperPrelude(["__hbc_defineOwn"]).code}
    var log = [];
    Object.defineProperty(Object.prototype, "z", { set: function () { log.push("set"); }, get: function () { return "proto"; }, configurable: true });
    Object.defineProperty(Array.prototype, "0", { set: function () { log.push("set0"); }, configurable: true });
    Object.prototype.get = function () { log.push("get"); };
    Object.prototype.value = 42;
    var realDp = Object.defineProperty;
    Object.defineProperty = function () { log.push("patched"); };
    var o = {}, a = [];
    var r = __hbc_defineOwn(o, "z", 5);
    __hbc_defineOwn(a, 0, 6);
    var d = Reflect.getOwnPropertyDescriptor(o, "z");
    Object.defineProperty = realDp; delete Object.prototype.get; delete Object.prototype.value; delete Object.prototype.z; delete Array.prototype[0];
    console.log(JSON.stringify([log, r, d.value, d.writable, d.enumerable, d.configurable, a.length, a[0]]));`;
  const run = spawnSync(process.execPath, ["-e", src], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), JSON.stringify([[], 5, 5, true, true, true, 1, 6]));
});

// --- sentinels and host objects ---------------------------------------------

test("review-M4-H3: __hbc_empty is a distinct symbol, not undefined", () => {
  const h = load("__hbc_empty");
  assert.equal(typeof h["__hbc_empty"], "symbol");
  // Collapsing it to `undefined` would disarm every TDZ check the bytecode has.
  assert.notEqual(h["__hbc_empty"], undefined);
  assert.equal(load("__hbc_empty")["__hbc_empty"] === h["__hbc_empty"], false, "each emitted module gets its own sentinel");
});

test("review-M4-H3: __hbc_HermesInternal.concat stringifies `this` and every argument", () => {
  const { __hbc_HermesInternal: hi } = load("__hbc_HermesInternal");
  assert.equal(hi.concat.call("a", "b", 1, null), "ab1null");
  // ToString, not ToPrimitive: Hermes renders an object as "[object Object]"
  // even when it has a valueOf.
  assert.equal(hi.concat.call("x", { valueOf: () => 5 }), "x[object Object]");
  // …but a Symbol must still throw, which String would not do.
  assert.throws(() => hi.concat.call("x", Symbol("s")), TypeError);
  assert.deepEqual(hi.getEpilogues(), []);
  assert.equal(hi.hasPromise(), true);
  assert.equal(hi.useEngineQueue(), false);
});

test("review-M4-H3: __hbc_delegated starts false and __hbc_b_generatorSetDelegated sets it", () => {
  const h = load("__hbc_b_generatorSetDelegated");
  assert.equal(h["__hbc_delegated"], false);
  assert.equal(h["__hbc_b_generatorSetDelegated"](), undefined);
  assert.equal(h["__hbc_delegated"], true, "the flag is module-scoped and the setter must reach it");
});

test("review-M4-H3: __hbc_unresolved_env throws, naming the site", () => {
  const h = load("__hbc_unresolved_env");
  assert.throws(
    () => h["__hbc_unresolved_env"]("store", 3, 17, 2),
    (e: unknown) => e instanceof Error && /unresolved environment store of slot 2/.test(e.message) && /fn#3 @17/.test(e.message),
  );
});

test("review-M4-H3: __hbc_bind_env / __hbc_env_view / __hbc_closure_env / __hbc_env_up / __hbc_env_load / __hbc_env_store reach the closure's real bindings (spec 03 §6.2 closure environment views)", () => {
  const h = load("__hbc_bind_env", "__hbc_env_view", "__hbc_closure_env", "__hbc_env_up", "__hbc_env_load", "__hbc_env_store");
  let outer = "o";
  let inner = 1;
  const fn = (): number => inner;
  const view = h["__hbc_env_view"](h["__hbc_env_view"](null, 0, () => outer, (v: string) => { outer = v; }), 2, () => inner, (v: number) => { inner = v; });
  assert.equal(h["__hbc_bind_env"](fn, view), fn, "binding returns the closure itself");
  assert.deepEqual(Object.keys(fn), [], "the view is not enumerable");
  const env = h["__hbc_closure_env"](fn);
  assert.equal(h["__hbc_env_load"](env, 2), 1);
  h["__hbc_env_store"](env, 2, 5);
  assert.equal(fn(), 5, "a store through the view is a store to the captured binding");
  const up = h["__hbc_env_up"](env, 1);
  assert.equal(h["__hbc_env_load"](up, 0), "o");
  h["__hbc_env_store"](up, 0, "x");
  assert.equal(outer, "x");
  assert.throws(() => h["__hbc_closure_env"](() => 0), TypeError, "an unbound closure fails loudly, never reads undefined");
});

// --- generator protocol ------------------------------------------------------

/** A v≤96 frame factory: `step(sent, isReturn, isThrow) -> [value, done]`. */
function countingFactory(n: number) {
  return function (): (sent: unknown, isReturn: boolean, isThrow: boolean) => [unknown, boolean] {
    let i = 0;
    return (sent, isReturn, isThrow) => {
      if (isThrow) throw sent;
      if (isReturn) return [sent, true];
      if (i >= n) return [undefined, true];
      return [i++, false];
    };
  };
}

test("review-M4-H3: __hbc_makeGenerator implements next/return/throw and the iterator protocol", () => {
  const h = load("__hbc_makeGenerator");
  const g = h["__hbc_makeGenerator"](countingFactory(2), undefined, []);
  assert.deepEqual(Object.getOwnPropertyNames(g), [], "a real generator object has no own properties");
  assert.equal(g[Symbol.iterator](), g);
  assert.deepEqual(g.next(), { value: 0, done: false });
  assert.deepEqual(g.next(), { value: 1, done: false });
  assert.deepEqual(g.next(), { value: undefined, done: true });
  // Finished: `.return(v)` still reports v, `.throw(e)` still throws.
  assert.deepEqual(g.next(), { value: undefined, done: true });
  assert.deepEqual(g.return(9), { value: 9, done: true });
  assert.throws(() => g.throw(new RangeError("x")), RangeError);
});

test("review-M4-H3: __hbc_makeGenerator refuses re-entry and finishes on a body throw", () => {
  const h = load("__hbc_makeGenerator");
  let self: { next(): unknown } | undefined;
  const reentrant = h["__hbc_makeGenerator"](
    () => () => {
      self!.next();
      return [1, false];
    },
    undefined,
    [],
  );
  self = reentrant;
  assert.throws(() => reentrant.next(), (e: unknown) => e instanceof TypeError && /executing generators/.test(e.message));

  const boom = h["__hbc_makeGenerator"](
    () => () => {
      throw new Error("body");
    },
    undefined,
    [],
  );
  assert.throws(() => boom.next(), /body/);
  // …and it is finished afterwards, not re-entered.
  assert.deepEqual(boom.next(), { value: undefined, done: true });
});

test("review-M4-H3: __hbc_makeGenerator passes a delegated result object through unwrapped", () => {
  const h = load("__hbc_makeGenerator", "__hbc_b_generatorSetDelegated");
  const inner = { value: "inner", done: false, extra: 1 };
  const g = h["__hbc_makeGenerator"](
    () => () => {
      h["__hbc_b_generatorSetDelegated"]();
      return [inner, false];
    },
    undefined,
    [],
  );
  assert.equal(g.next(), inner, "yield* must yield the inner iterator's own result object");
});

test("review-M4-H3: __hbc_makeGeneratorLowered maps next/throw/return onto the v≥97 body", () => {
  const h = load("__hbc_makeGeneratorLowered");
  const seen: [number, unknown][] = [];
  const g = h["__hbc_makeGeneratorLowered"]((mode: number, v: unknown) => {
    seen.push([mode, v]);
    return { value: v, done: false };
  });
  assert.deepEqual(Object.getOwnPropertyNames(g), []);
  assert.equal(g[Symbol.iterator](), g);
  g.next("a");
  g.throw("b");
  g.return("c");
  assert.deepEqual(seen, [
    [0, "a"],
    [1, "b"],
    [2, "c"],
  ]);
});

// --- `arguments` -------------------------------------------------------------

test("review-M4-H3: __hbc_arguments builds an UNMAPPED arguments object (D14)", () => {
  const h = load("__hbc_arguments");
  const a = h["__hbc_arguments"](["x", "y"]);
  assert.equal(a.length, 2);
  assert.equal(a[0], "x");
  assert.equal(Object.prototype.toString.call(a), "[object Arguments]");
  assert.equal(typeof a[Symbol.iterator], "function");
  // Hermes 84–99 does not alias parameters, so writing must not reach anything.
  a[0] = "z";
  assert.equal(a[0], "z");
});

test("review-M4-H3: __hbc_argsLive picks the reified object once one exists, the frame's arguments before", () => {
  const h = load("__hbc_argsLive");
  const raw = ["frame"];
  const reified = ["reified"];
  // The lazy-arguments register holds `undefined` until a `ReifyArguments*`
  // writes the materialised object into it (docs/BUGS.md
  // `arity/arguments-aliasing`), so `undefined` means "read the frame".
  assert.equal(h["__hbc_argsLive"](undefined, raw), raw);
  assert.equal(h["__hbc_argsLive"](reified, raw), reified);
  // Anything else the register can hold is the object, including falsy values
  // -- only `undefined` is the unmaterialised sentinel.
  assert.equal(h["__hbc_argsLive"](null, raw), null);
  assert.equal(h["__hbc_argsLive"](0, raw), 0);
});

// --- iteration opcodes -------------------------------------------------------

test("review-M4-H3: __hbc_notIterable reproduces the real Hermes VM's wording (measured on tools/hermesc/v84,v96/hermes and tools/hermes-vm/v99/bin/hermes, not V8/Node's), shared by __hbc_iterBegin and __hbc_b_arraySpread", () => {
  const h = load("__hbc_notIterable");
  for (const [value, text] of [
    [null, "Cannot convert null value to object"],
    [undefined, "Cannot convert undefined value to object"],
    [7, "iterator method is not callable"],
    [true, "iterator method is not callable"],
    [{}, "iterator method is not callable"],
    [() => {}, "iterator method is not callable"],
  ] as const) {
    assert.throws(
      () => h["__hbc_notIterable"](value),
      (e: unknown) => e instanceof TypeError && e.message === text,
      `wrong text for ${String(value)}`,
    );
  }
});

test("review-M4-H3: __hbc_iterBegin returns [iterator, next] and reproduces Hermes's message", () => {
  const h = load("__hbc_iterBegin");
  // A Set, not an array: a real array takes the VM's index fast path (below).
  const [it, next] = h["__hbc_iterBegin"](new Set([1, 2]));
  assert.equal(typeof next, "function");
  assert.deepEqual(next.call(it), { value: 1, done: false });
  for (const [value, text] of [
    [null, "Cannot convert null value to object"],
    [undefined, "Cannot convert undefined value to object"],
    [7, "iterator method is not callable"],
    [true, "iterator method is not callable"],
    [{}, "iterator method is not callable"],
  ] as const) {
    assert.throws(
      () => h["__hbc_iterBegin"](value),
      (e: unknown) => e instanceof TypeError && e.message === text,
      `wrong text for ${String(value)}`,
    );
  }
});

test("review-M4-H3: __hbc_iterNext reports exhaustion by clearing the iterator", () => {
  const h = load("__hbc_iterBegin", "__hbc_iterNext");
  const [it, next] = h["__hbc_iterBegin"](new Set([5]));
  assert.deepEqual(h["__hbc_iterNext"](it, next), [5, it]);
  assert.deepEqual(h["__hbc_iterNext"](it, next), [undefined, undefined]);
  // An already-cleared iterator is a no-op, not a crash.
  assert.deepEqual(h["__hbc_iterNext"](undefined, next), [undefined, undefined]);
  assert.throws(() => h["__hbc_iterNext"]({}, () => 1), (e: unknown) => e instanceof TypeError && /not an object/.test(e.message));
});

test("huntr-1214: __hbc_iterBegin/__hbc_iterNext walk a real array by index, like caseIteratorBegin's fast path (fixture 1293)", () => {
  const h = load("__hbc_iterBegin", "__hbc_iterNext");
  const arr = [5, 6];
  const [state, src] = h["__hbc_iterBegin"](arr);
  assert.equal(state, 0);
  assert.equal(src, arr);
  assert.deepEqual(h["__hbc_iterNext"](0, arr), [5, 1]);
  arr.push(7); // length is re-read every step
  assert.deepEqual(h["__hbc_iterNext"](2, arr), [7, 3]);
  assert.deepEqual(h["__hbc_iterNext"](3, arr), [undefined, undefined]);
  // An own Symbol.iterator leaves the fast path.
  const own = [1];
  (own as any)[Symbol.iterator] = function* () { yield "own"; };
  assert.equal(typeof h["__hbc_iterBegin"](own)[0], "object");
  assert.throws(() => h["__hbc_iterBegin"]({ [Symbol.iterator]: () => 5 }), (e: unknown) => e instanceof TypeError && e.message === "iterator is not an object");
});

test("huntr-1214: __hbc_b_copyDataProperties defines, and excludes only the excluded object's own keys (fixture 1290)", () => {
  const h = load("__hbc_b_copyDataProperties");
  const src = JSON.parse('{"__proto__":{"x":1},"toString":2,"y":3}');
  const out = h["__hbc_b_copyDataProperties"]({}, src, { y: 0 });
  assert.deepEqual(Object.keys(out), ["__proto__", "toString"]);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
});

test("huntr-1214: __hbc_b_arraySpread reads next once and rejects a non-object result (fixture 1292)", () => {
  const h = load("__hbc_b_arraySpread");
  let reads = 0;
  let i = 0;
  const it = { [Symbol.iterator]() { return this; }, get next() { reads++; return () => (i++ < 2 ? { value: i, done: false } : { done: true }); } };
  const target: unknown[] = [];
  assert.equal(h["__hbc_b_arraySpread"](target, it, 0), 2);
  assert.deepEqual(target, [1, 2]);
  assert.equal(reads, 1);
  const bad = { [Symbol.iterator]() { return { next: () => 1 }; } };
  assert.throws(() => h["__hbc_b_arraySpread"]([], bad, 0), (e: unknown) => e instanceof TypeError && /not an object/.test(e.message));
});

test("review-M4-H3: __hbc_iterClose calls .return, and swallows only when told to", () => {
  const h = load("__hbc_iterClose");
  let closed = 0;
  h["__hbc_iterClose"]({ return: () => ((closed += 1), {}) }, false);
  assert.equal(closed, 1);
  // No `.return`, or a non-object receiver: nothing happens.
  h["__hbc_iterClose"]({}, false);
  h["__hbc_iterClose"](null, false);
  h["__hbc_iterClose"](undefined, false);
  // A non-object result is a TypeError…
  assert.throws(() => h["__hbc_iterClose"]({ return: () => 1 }, false), TypeError);
  // …and `ignoreInner` swallows a throw from `.return` itself.
  h["__hbc_iterClose"](
    {
      return: () => {
        throw new Error("inner");
      },
    },
    true,
  );
});

test("review-M4-H3: __hbc_pnames / __hbc_nextPName drive for-in, skipping deleted keys", () => {
  const h = load("__hbc_pnames", "__hbc_nextPName");
  assert.equal(h["__hbc_pnames"](null), undefined);
  assert.equal(h["__hbc_pnames"](undefined), undefined);
  const o: Record<string, number> = { a: 1, b: 2, c: 3 };
  const list = h["__hbc_pnames"](o);
  assert.deepEqual(list, ["a", "b", "c"]);
  // for-in includes inherited enumerable keys.
  assert.deepEqual(h["__hbc_pnames"](Object.create({ p: 1 })), ["p"]);
  // A key deleted mid-loop must be skipped, not visited as undefined.
  delete o["b"];
  const seen: unknown[] = [];
  let i = 0;
  for (;;) {
    const [k, next] = h["__hbc_nextPName"](list, o, i);
    i = next;
    if (k === undefined) break;
    seen.push(k);
  }
  assert.deepEqual(seen, ["a", "c"]);
  // Primitives are boxed, like `for (k in "ab")`.
  assert.deepEqual(h["__hbc_nextPName"](["0"], "ab", 0), ["0", 1]);
});

// --- CallBuiltin internals ---------------------------------------------------

test("review-M4-H3: __hbc_b_apply calls with a `this`, constructs without one", () => {
  const h = load("__hbc_b_apply");
  function f(this: unknown, a: number, b: number): number {
    return a + b;
  }
  assert.equal(h["__hbc_b_apply"](f, [1, 2], undefined), 3);
  function C(this: { v: number }, v: number): void {
    this.v = v;
  }
  // Two arguments = construct (the arity is the signal, not a flag).
  assert.equal(h["__hbc_b_apply"](C, [7]).v, 7);
});

test("review-M4-H3: __hbc_b_applyWithNewTarget constructs with the given new.target", () => {
  const h = load("__hbc_b_applyWithNewTarget");
  function Base(this: { tag: string }): void {
    this.tag = "base";
  }
  function Derived(): void {}
  Derived.prototype = { kind: "derived" };
  // Four arguments, the builtin's own signature (func, argArray, thisArg,
  // newTarget) and what `src/emit/lower.ts` lowers --
  // the docs/BUGS.md row: the receiver is unused on this path.
  const o = h["__hbc_b_applyWithNewTarget"](Base, [], undefined, Derived);
  assert.equal(o.tag, "base");
  assert.equal(Object.getPrototypeOf(o), Derived.prototype, "new.target supplies the prototype");
});

test("review-M4-H3: __hbc_b_arraySpread writes from `index` and returns the next index", () => {
  const h = load("__hbc_b_arraySpread");
  const target: unknown[] = ["keep"];
  assert.equal(h["__hbc_b_arraySpread"](target, [1, 2, 3], 1), 4);
  assert.deepEqual(target, ["keep", 1, 2, 3]);
  // Any iterable, not just arrays.
  assert.equal(h["__hbc_b_arraySpread"]([], new Set(["a"]), 0), 1);
  assert.throws(
    () => h["__hbc_b_arraySpread"]([], 5, 0),
    (e: unknown) => e instanceof TypeError && e.message === "iterator method is not callable",
  );
  assert.throws(
    () => h["__hbc_b_arraySpread"]([], undefined, 0),
    (e: unknown) => e instanceof TypeError && e.message === "Cannot convert undefined value to object",
  );
});

test("review-M4-H3: __hbc_b_copyDataProperties copies own enumerable keys, minus the excluded", () => {
  const h = load("__hbc_b_copyDataProperties");
  const source = Object.create({ inherited: 1 }) as Record<string, unknown>;
  source["a"] = 1;
  source["b"] = 2;
  Object.defineProperty(source, "hidden", { value: 3, enumerable: false });
  const sym = Symbol("s");
  source[sym as unknown as string] = 4;
  const target = h["__hbc_b_copyDataProperties"]({}, source, { b: true });
  assert.deepEqual(Object.keys(target), ["a"]);
  assert.equal(target[sym], 4, "symbol keys are own enumerable properties too");
  assert.equal("inherited" in Object.getOwnPropertyNames(target), false);
  // null/undefined sources are a no-op, per the spec's CopyDataProperties.
  assert.deepEqual(h["__hbc_b_copyDataProperties"]({ k: 1 }, null, undefined), { k: 1 });
});

test("review-M4-H3: __hbc_b_copyRestArgs slices an arguments object from an index", () => {
  const h = load("__hbc_b_copyRestArgs");
  const args = (function (this: unknown, ...rest: number[]): IArguments {
    void rest;
    // eslint-disable-next-line prefer-rest-params
    return arguments;
  })(1, 2, 3);
  assert.deepEqual(h["__hbc_b_copyRestArgs"](args, 1), [2, 3]);
  assert.deepEqual(h["__hbc_b_copyRestArgs"](args, 5), []);
  assert.ok(Array.isArray(h["__hbc_b_copyRestArgs"](args, 0)), "a rest parameter is a real Array");
});

test("review-M4-H3: __hbc_b_ensureObject throws the VM's own message for a non-object", () => {
  const h = load("__hbc_b_ensureObject");
  assert.equal(h["__hbc_b_ensureObject"]({}, "m"), undefined);
  assert.equal(h["__hbc_b_ensureObject"](() => 0, "m"), undefined);
  for (const v of [null, undefined, 1, "s", true, Symbol("x")]) {
    assert.throws(() => h["__hbc_b_ensureObject"](v, "iterator result is not an object"), (e: unknown) => e instanceof TypeError && e.message === "iterator result is not an object");
  }
});

test("review-M4-H3: __hbc_b_getMethod is GetMethod: null/undefined -> undefined, non-callable -> TypeError", () => {
  const h = load("__hbc_b_getMethod");
  assert.equal(h["__hbc_b_getMethod"]({}, "missing"), undefined);
  assert.equal(h["__hbc_b_getMethod"]({ m: null }, "m"), undefined);
  assert.equal(h["__hbc_b_getMethod"](null, "m"), undefined);
  assert.equal(h["__hbc_b_getMethod"](undefined, "m"), undefined);
  const f = (): number => 1;
  assert.equal(h["__hbc_b_getMethod"]({ m: f }, "m"), f);
  assert.throws(() => h["__hbc_b_getMethod"]({ m: 5 }, "m"), TypeError);
});

test("review-M4-H3: __hbc_b_getTemplateObject freezes, sets .raw, and caches by site id", () => {
  const h = load("__hbc_b_getTemplateObject");
  // dup = false: cooked strings follow the raw ones in the argument list.
  const a = h["__hbc_b_getTemplateObject"](1, false, "a\n", "b", "a\\n", "b");
  assert.deepEqual([...a], ["a\\n", "b"]);
  assert.deepEqual([...a.raw], ["a\n", "b"]);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.raw));
  // Same site id -> the *same object*, which is what a tagged template promises.
  assert.equal(h["__hbc_b_getTemplateObject"](1, false, "x", "x"), a);
  // dup = true: cooked === raw.
  const b = h["__hbc_b_getTemplateObject"](2, true, "only");
  assert.deepEqual([...b], ["only"]);
  assert.deepEqual([...b.raw], ["only"]);
  assert.notEqual(b, a);
});

test("review-M4-H3: __hbc_b_initRegexNamedGroups returns the regexp unchanged", () => {
  const h = load("__hbc_b_initRegexNamedGroups");
  const re = /(?<y>\d+)/;
  assert.equal(h["__hbc_b_initRegexNamedGroups"](re), re);
  // V8 already populates `.groups`; the builtin exists only to satisfy the call.
  assert.equal("2026".match(h["__hbc_b_initRegexNamedGroups"](re))!.groups!["y"], "2026");
});

test("review-M4-H3: __hbc_b_throwTypeError / __hbc_b_throwReferenceError throw the named type", () => {
  const h = load("__hbc_b_throwTypeError", "__hbc_b_throwReferenceError");
  assert.throws(() => h["__hbc_b_throwTypeError"]("nope"), (e: unknown) => e instanceof TypeError && e.message === "nope");
  assert.throws(() => h["__hbc_b_throwReferenceError"]("gone"), (e: unknown) => e instanceof ReferenceError && e.message === "gone");
});

test("review-M4-H3: __hbc_privGet / __hbc_privSet are own-only and throw on a missing field or primitive (review-1110 iife/private)", () => {
  const h = load("__hbc_privName", "__hbc_privAdd", "__hbc_privGet", "__hbc_privSet");
  const name = h["__hbc_privName"]("#x");
  const o: Record<symbol, unknown> = {};
  h["__hbc_privAdd"](o, name, 1);
  assert.equal(h["__hbc_privGet"](o, name), 1);
  assert.equal(h["__hbc_privSet"](o, name, 2), 2);
  assert.equal(h["__hbc_privGet"](o, name), 2);
  const child = Object.create(o);
  assert.throws(() => h["__hbc_privGet"](child, name), TypeError);
  assert.throws(() => h["__hbc_privSet"](child, name, 3), TypeError);
  assert.equal(Reflect.ownKeys(child).length, 0);
  assert.throws(() => h["__hbc_privGet"](3, name), TypeError);
  assert.throws(() => h["__hbc_privSet"]("s", name, 1), TypeError);
  assert.throws(() => h["__hbc_privGet"](null, name), TypeError);
});

test("review-M4-H3: __hbc_privName / __hbc_privAdd / __hbc_privIn keep one WeakMap per private name (privwm-1213)", () => {
  const h = load("__hbc_privName", "__hbc_privAdd", "__hbc_privIn", "__hbc_privGet");
  const name = h["__hbc_privName"]("#x");
  assert.ok(name instanceof WeakMap);
  assert.equal((name as unknown as { description: string }).description, "#x");
  // Not a property: a frozen object is stamped, reflection sees nothing.
  const frozen = Object.freeze({});
  h["__hbc_privAdd"](frozen, name, "v");
  assert.equal(h["__hbc_privGet"](frozen, name), "v");
  assert.equal(Reflect.ownKeys(frozen).length, 0);
  assert.throws(() => h["__hbc_privAdd"](frozen, name, "w"), TypeError);
  // A brand test runs no Proxy trap and is false for the proxy.
  const traps: string[] = [];
  const px = new Proxy(frozen, { has: () => { traps.push("has"); return true; }, getOwnPropertyDescriptor: (t, k) => { traps.push("gopd"); return Reflect.getOwnPropertyDescriptor(t, k); } });
  assert.equal(h["__hbc_privIn"](px, name), false);
  assert.equal(h["__hbc_privIn"](frozen, name), true);
  assert.deepEqual(traps, []);
  assert.throws(() => h["__hbc_privIn"](1, name), TypeError);
  assert.throws(() => h["__hbc_privIn"](undefined, name), TypeError);
});

test("review-M4-H3: __hbc_b_silentSetPrototypeOf sets, and swallows a failure", () => {
  const h = load("__hbc_b_silentSetPrototypeOf");
  const proto = { p: 1 };
  const o: Record<string, unknown> = {};
  assert.equal(h["__hbc_b_silentSetPrototypeOf"](o, proto), undefined);
  assert.equal(Object.getPrototypeOf(o), proto);
  // A non-extensible object makes setPrototypeOf throw — "silent" is the point.
  const sealed = Object.preventExtensions({});
  assert.equal(h["__hbc_b_silentSetPrototypeOf"](sealed, proto), undefined);
});

test("review-M4-H3: __hbc_b_exportAll copies every enumerable key except `default`", () => {
  const h = load("__hbc_b_exportAll");
  const target: Record<string, unknown> = {};
  assert.equal(h["__hbc_b_exportAll"](target, { a: 1, default: 2, b: 3 }), undefined);
  assert.deepEqual(target, { a: 1, b: 3 } as Record<string, unknown>);
  // for-in, so inherited names come too — that is what `export *` does.
  h["__hbc_b_exportAll"](target, Object.create({ c: 4 }));
  assert.equal(target["c"], 4);
});

test("review-M4-H3: __hbc_b_spawnAsync drives a generator body as an async function", async () => {
  const h = load("__hbc_b_spawnAsync");
  // Resolve path, including a value awaited through a promise.
  const ok = await h["__hbc_b_spawnAsync"](
    function* (a: number) {
      const v = (yield Promise.resolve(a)) as number;
      return v + 1;
    },
    undefined,
    [1],
  );
  assert.equal(ok, 2);
  // A rejected await is thrown back INTO the body, where it can be caught.
  const caught = await h["__hbc_b_spawnAsync"](
    function* () {
      try {
        yield Promise.reject(new Error("boom"));
      } catch (e) {
        return `caught ${(e as Error).message}`;
      }
      return "not reached";
    },
    undefined,
    [],
  );
  assert.equal(caught, "caught boom");
  // A body that throws rejects the promise.
  await assert.rejects(
    h["__hbc_b_spawnAsync"](
      function* () {
        throw new Error("thrown");
        // eslint-disable-next-line no-unreachable
        yield 1;
      },
      undefined,
      [],
    ),
    /thrown/,
  );
  // `thisArg` and a missing `args` both work.
  assert.equal(
    await h["__hbc_b_spawnAsync"](
      function* (this: { v: number }) {
        return this.v;
      },
      { v: 9 },
      undefined,
    ),
    9,
  );
});

test("review-M4-H3: __hbc_b_makeAsyncIterator is __hbc_b_spawnAsync", () => {
  const h = load("__hbc_b_makeAsyncIterator");
  assert.equal(h["__hbc_b_makeAsyncIterator"], h["__hbc_b_spawnAsync"]);
  assert.deepEqual(HELPERS["__hbc_b_makeAsyncIterator"]!.deps, ["__hbc_b_spawnAsync"]);
});

test("review-M4-H3: __hbc_b_awaitAsyncGenerator is Promise.resolve", async () => {
  const h = load("__hbc_b_awaitAsyncGenerator");
  assert.equal(await h["__hbc_b_awaitAsyncGenerator"](1), 1);
  const p = Promise.resolve(2);
  assert.equal(h["__hbc_b_awaitAsyncGenerator"](p), p, "an existing promise passes through");
  await assert.rejects(h["__hbc_b_awaitAsyncGenerator"](Promise.reject(new Error("r"))), /r/);
});

test("review-M4-H3: __hbc_b_requireFast refuses rather than inventing a module loader", () => {
  const h = load("__hbc_b_requireFast");
  assert.throws(() => h["__hbc_b_requireFast"](12), (e: unknown) => e instanceof TypeError && /require\(12\) is not available outside a Metro host/.test(e.message));
});

test("review-M4-H3: __hbc_b_setFunctionName applies the ES SetFunctionName prefix for the getter/setter kinds", () => {
  const h = load("__hbc_b_setFunctionName");
  const f = (): void => {};
  h["__hbc_b_setFunctionName"](f, "run1", 0);
  assert.equal(f.name, "run1");
  const g = (): void => {};
  h["__hbc_b_setFunctionName"](g, "value", 1);
  assert.equal(g.name, "get value");
  const s = (): void => {};
  h["__hbc_b_setFunctionName"](s, "value", 2);
  assert.equal(s.name, "set value");
  // A symbol key becomes "[description]", an absent description the empty string.
  const sym = (): void => {};
  h["__hbc_b_setFunctionName"](sym, Symbol("iterator"), 0);
  assert.equal(sym.name, "[iterator]");
  const anon = (): void => {};
  h["__hbc_b_setFunctionName"](anon, Symbol(), 0);
  assert.equal(anon.name, "");
  // `name` stays non-enumerable and configurable, as on any real function.
  const d = Object.getOwnPropertyDescriptor(f, "name");
  assert.equal(d?.enumerable, false);
  assert.equal(d?.configurable, true);
});

test("review-M4-H3: __hbc_b_functionPrototypeApply and __hbc_b_functionPrototypeCall forward through Function.prototype.apply", () => {
  const h = load("__hbc_b_functionPrototypeApply", "__hbc_b_functionPrototypeCall");
  function f(this: { t: string }, a: number, b: number): string {
    return `${this.t}${a}${b}`;
  }
  assert.equal(h["__hbc_b_functionPrototypeApply"](f, { t: "T" }, [1, 2]), "T12");
  assert.equal(h["__hbc_b_functionPrototypeCall"](f, { t: "T" }, 1, 2), "T12");
  // They must use the *original* Function.prototype.apply, not the callee's own
  // `.apply` property, so a shadowed one is ignored.
  const shadowed = Object.assign(function (): string {
    return "real";
  }, { apply: () => "hijacked" });
  assert.equal(h["__hbc_b_functionPrototypeApply"](shadowed, undefined, []), "real");
});

test("review-M4-H3: __hbc_b_applyArguments forwards a caller's arguments, constructing when new.target is set", () => {
  const h = load("__hbc_b_applyArguments");
  function sum(this: unknown, a: number, b: number): number {
    return a + b;
  }
  const callerArgs = (function (...rest: number[]): IArguments {
    void rest;
    // eslint-disable-next-line prefer-rest-params
    return arguments;
  })(2, 3);
  assert.equal(h["__hbc_b_applyArguments"](callerArgs, sum, undefined, undefined), 5);
  // The measured shape: an implicit derived constructor's super(...arguments).
  function Base(this: { v: unknown }, v: unknown): void {
    this.v = v;
  }
  function Derived(): void {}
  Derived.prototype = { kind: "derived" };
  const o = h["__hbc_b_applyArguments"](callerArgs, Base, undefined, Derived);
  assert.equal(o.v, 2);
  assert.equal(Object.getPrototypeOf(o), Derived.prototype);
});

// --- the ratchet -------------------------------------------------------------

/** Every helper this file claims to cover, one `test(...)` each. */
const TESTED = new Set(Object.keys(HELPERS));

test("review-M4-H3: every helper has a unit test in this file (spec 05 §7.1 rule 4)", () => {
  const source = readFileSync(new URL(import.meta.url).pathname, "utf8");
  const titles = [...source.matchAll(/^test\("(review-M4-H3: [^"]+)"/gm)].map((m) => m[1]!);
  assert.ok(titles.length > 25, `only ${titles.length} helper tests found — the title convention changed`);
  const missing = [...TESTED].filter((name) => !titles.some((t) => t.includes(name)));
  assert.deepEqual(missing, [], "helpers named in no `test(\"review-M4-H3: …\")` title");
});

test("review-M4-H3: every helper has a row in docs/LOWERING-CATALOGUE.md (spec 05 §7.1 rule 4)", () => {
  const catalogue = readFileSync(join(repoRoot(), "docs", "LOWERING-CATALOGUE.md"), "utf8");
  const missing = [...TESTED].filter((name) => !catalogue.includes(`\`${name}\``));
  assert.deepEqual(missing, [], "helpers with no catalogue row");
});

test("review-q5 finding 3: __hbc_declareGlobal does not look up Function.prototype.call at run time", () => {
  const out = declareRun(`Object.defineProperty(globalThis, "h", { value: 7, writable: false, enumerable: false, configurable: true });
    var realCall = Function.prototype.call, hits = 0;
    Function.prototype.call = function () { hits++; return false; };
    __hbc_declareGlobal("h");
    Function.prototype.call = realCall;
    var d = Object.getOwnPropertyDescriptor(globalThis, "h");
    console.log(JSON.stringify([hits, d.value, d.configurable]));`);
  assert.equal(out, JSON.stringify([0, 7, false]));
});
