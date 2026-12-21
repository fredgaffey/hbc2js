// docs/specs/05-emitter.md §7 -- the runtime helper prelude.
//
// Every helper here implements a Hermes VM primitive that has no direct JS
// surface form: the generator resume protocol, `arguments` reification, the
// iteration opcodes (`IteratorBegin`/`IteratorNext`/`IteratorClose`,
// `GetPNameList`/`GetNextPName`), and the *internal* entries of the
// `CallBuiltin` table (`arraySpread`, `copyDataProperties`, `spawnAsync`, ...)
// which are runtime intrinsics, not JS globals. "It would be repetitive
// otherwise" is never a reason: property access, arithmetic, comparisons,
// `typeof`, `instanceof`, literals, `throw` and `try` all lower inline.
//
// Builtins that *are* real JS globals (`Math.floor`, `JSON.stringify`,
// `Object.keys`, `Array.isArray`, `String.fromCharCode`, `globalThis.Symbol`, ...)
// get no helper at all -- src/emit/calls.ts emits the call directly.
//
// Each helper is emitted only when used (`helpersUsed`, EM-03), in dependency
// order, and the set is byte-stable.

export interface Helper {
  readonly name: string;
  readonly deps: readonly string[];
  readonly source: string;
}

function h(name: string, source: string, deps: readonly string[] = []): [string, Helper] {
  return [name, { name, deps, source: source.trim() }];
}

export const HELPERS: Readonly<Record<string, Helper>> = Object.fromEntries([
  // The VM's "empty" sentinel: the value a TDZ binding holds before its
  // initialiser runs, written by `LoadConstEmpty` and tested by `ThrowIfEmpty`
  // and `ThrowIfThisInitialized`. It has no JS surface form -- collapsing it to
  // `undefined` would silently disarm every TDZ check the bytecode does have,
  // which §8 forbids just as firmly as inventing one it does not.
  h("__hbc_empty", `var __hbc_empty = Symbol("empty");`),

  // The Hermes host object the compiler calls into. Only the entry points real
  // bytecode reaches are provided, each matching the observed calling
  // convention: `concat` is invoked with the first string as `this` and the
  // remaining pieces as arguments (43-template-literals v94,
  // `Call3 r5, r6, r5, r3, r2`).
  h(
    "__hbc_HermesInternal",
    `
var __hbc_HermesInternal = {
  concat: function () {
    // ToString on every piece, not ToPrimitive: Hermes renders an object
    // argument as "[object Object]" even when it has a valueOf. A Symbol still
    // has to throw, which String() would not do, so it goes through unary plus.
    var str = function (v) { return typeof v === "symbol" ? "" + v : String(v); };
    var s = str(this);
    for (var i = 0; i < arguments.length; i++) s += str(arguments[i]);
    return s;
  },
  getEpilogues: function () { return []; },
  hasPromise: function () { return true; },
  useEngineQueue: function () { return false; },
  enqueueJob: function (job) { Promise.resolve().then(job); }
};
`,
  ),

  // `yield*` at v<=96: the body computes the *inner* iterator's result object
  // and marks the generator delegated, and the VM then passes that object
  // through as the outer generator's own result instead of wrapping the value
  // again (25-generator-delegation). The flag is module-scoped because
  // `CallBuiltin generatorSetDelegated` names no generator: it always means
  // "the one currently stepping".
  // `DeclareGlobalVar` (top-level `var` / function declaration). The VM does
  // defineOwnProperty(global, name, {enumerable: true, writable: true,
  // configurable: false}) without a value and swallows the failure when the
  // property already exists (measured on v94/v96/v99 VMs, constructs/1302): a
  // new binding is a non-configurable `undefined` data property (`delete`
  // returns false, constructs/1241 and 1300); an existing configurable one
  // keeps its value but becomes a non-configurable, enumerable, writable data
  // property; an existing non-configurable one is unchanged. Every define
  // carries an explicit `value`: node:vm's global interceptor (the harness
  // sandbox) mis-applies a value-less data descriptor (it yields a
  // non-writable property). Its surface form (`var x` in script
  // global code) is unavailable in every context hbc2js emits into (IIFE, CJS),
  // so it is a D22 primitive (D22b). `[[DefineOwnProperty]]` never runs an
  // inherited setter (`__proto__`, constructs/1230), the null-prototype
  // descriptor ignores `get`/`set` planted on Object.prototype, and the
  // intrinsics are captured at install time, before any program code
  // (`hasOwnProperty` is called through the captured `Reflect.apply`, never
  // `.bind`: EM-04 holds for the helpers too).
  h(
    "__hbc_declareGlobal",
    `
var __hbc_declareGlobal = (function (G, apply, hasOwn, getOwnPropertyDescriptor, defineProperty) {
  return function __hbc_declareGlobal(name) {
    var d = getOwnPropertyDescriptor(G, name);
    if (d === undefined) defineProperty(G, name, { __proto__: null, value: undefined, writable: true, enumerable: true, configurable: false });
    else if (d.configurable) defineProperty(G, name, { __proto__: null, value: apply(hasOwn, d, ["value"]) ? d.value : undefined, writable: true, enumerable: true, configurable: false });
  };
})(globalThis, Reflect.apply, Object.prototype.hasOwnProperty, Object.getOwnPropertyDescriptor, Object.defineProperty);
`,
  ),
  // findings row 18 (putown-define-1221): an object/array literal element
  // store the literal passes did not fold (`--passes=none`, an index after a
  // spread, a key after a computed one). The VM DEFINES it (`PutOwnByIndex`,
  // `PutOwnByVal`, `PutNewOwnById`, ...): an accessor for the key on
  // Array.prototype/Object.prototype never runs, which `o[k] = v` would do
  // (constructs/932, 1976, 1977). The descriptor has a null prototype, so a
  // `get`/`set`/`value` planted on Object.prototype is not read, and
  // `Object.defineProperty` is captured at install time. Returns the value so
  // the call can stand where the assignment expression stood.
  h(
    "__hbc_defineOwn",
    `
var __hbc_defineOwn = (function (defineProperty) {
  return function __hbc_defineOwn(o, k, v) {
    defineProperty(o, k, { __proto__: null, value: v, writable: true, enumerable: true, configurable: true });
    return v;
  };
})(Object.defineProperty);
`,
  ),
  h("__hbc_delegated", `var __hbc_delegated = false;`),

  // Spec 03 §6.2 closure environment views: hermesc inlined a call to a known
  // closure somewhere its captured scope is not lexically visible and reads
  // the callee's captures through GetClosureEnvironment. Every creation site
  // of that function binds a view (getter/setter per exposed slot, closing
  // over the real bindings) under a registry symbol, so the reader reaches
  // the very same variables at runtime.
  h(
    "__hbc_bind_env",
    `
function __hbc_bind_env(fn, view) {
  Object.defineProperty(fn, Symbol.for("hbc2js.env"), { value: view, configurable: true });
  return fn;
}
`,
  ),
  h(
    "__hbc_env_view",
    `
function __hbc_env_view(parent) {
  var cells = {};
  for (var i = 1; i < arguments.length; i += 3) cells[arguments[i]] = [arguments[i + 1], arguments[i + 2]];
  return { p: parent, c: cells };
}
`,
  ),
  h(
    "__hbc_closure_env",
    `
function __hbc_closure_env(fn) {
  var view = fn[Symbol.for("hbc2js.env")];
  if (view === undefined) throw new TypeError("hbc2js: closure has no bound environment view");
  return view;
}
`,
  ),
  h("__hbc_env_up", `function __hbc_env_up(view, levels) { while (levels-- > 0) view = view.p; return view; }`),
  h("__hbc_env_load", `function __hbc_env_load(view, slot) { return view.c[slot][0](); }`),
  h("__hbc_env_store", `function __hbc_env_store(view, slot, value) { view.c[slot][1](value); }`),

  h(
    "__hbc_unresolved_env",
    `
function __hbc_unresolved_env(kind, fnIndex, offset, slot) {
  throw new Error(
    "hbc2js: unresolved environment " + kind + " of slot " + slot +
    " (fn#" + fnIndex + " @" + offset + "). Decompiled with --lenient-env, so this " +
    "access was emitted as a marker instead of aborting the module; its value is " +
    "genuinely unknown. See docs/specs/03-cfg.md 6.4."
  );
}
`,
  ),

  // -------------------------------------------------------------------------
  // §7.2.1 — v<=96 generator protocol.
  //
  // The body is emitted as a *frame factory*: calling it allocates one
  // generator instance's registers and environment slots and returns a `step`
  // function. That is what makes `SaveGenerator`/`ResumeGenerator` expressible
  // at all -- the VM saves and restores the whole register frame across a
  // suspend, so the frame has to outlive a single call.
  //
  //   step(sent, isReturn, isThrow) -> [value, done]
  //
  // `isThrow` has no counterpart in `ResumeGenerator`'s operands because the VM
  // implements `.throw()` by raising at the saved pc; the emitter reproduces
  // that by following every `ResumeGenerator` with `if (isThrow) throw sent;`,
  // so the exception unwinds through the body's own handlers exactly as it does
  // under Hermes.
  // -------------------------------------------------------------------------
  h(
    "__hbc_makeGenerator",
    `
function __hbc_makeGenerator(factory, thisArg, args) {
  var step = Reflect.apply(factory, thisArg, args);
  var finished = false;
  var running = false;
  function resume(sent, isReturn, isThrow) {
    if (running) throw new TypeError("Generator functions may not be called on executing generators");
    if (finished) {
      if (isThrow) throw sent;
      return { value: isReturn ? sent : undefined, done: true };
    }
    running = true;
    __hbc_delegated = false;
    var r;
    try {
      r = step(sent, isReturn, isThrow);
    } catch (e) {
      finished = true;
      running = false;
      throw e;
    }
    running = false;
    if (r[1]) {
      finished = true;
      return { value: r[0], done: true };
    }
    // Delegated (yield-star): the body already produced the inner iterator's
    // result object, which is passed through unwrapped.
    if (__hbc_delegated) return r[0];
    return { value: r[0], done: false };
  }
  // The protocol methods go on a per-instance *prototype* so the object the
  // program sees has no own properties, exactly like a real generator object --
  // the equivalence checker encodes own properties, and a real generator encodes
  // as an empty object.
  var proto = {
    next: function (v) { return resume(v, false, false); },
    return: function (v) { return resume(v, true, false); },
    throw: function (e) { return resume(e, false, true); }
  };
  proto[Symbol.iterator] = function () { return this; };
  return Object.create(proto);
}
`,
    ["__hbc_delegated"],
  ),

  // -------------------------------------------------------------------------
  // §7.2 — v>=97 generator shim. The lowered body is a complete state machine
  // that keeps its status and resume index in environment slots and returns the
  // `{value, done}` object itself, so the shim is only the iterator-protocol
  // adapter. Action codes read off the v99 dump of 23-generator-basic function
  // #3: `LoadParam r3, 1` is the action and `LoadParam r0, 2` the value;
  // action 1 reaches `Throw r0` and action 2 the `{value, done: true}` arm.
  // -------------------------------------------------------------------------
  h(
    "__hbc_makeGeneratorLowered",
    `
function __hbc_makeGeneratorLowered(body) {
  // Own-property-free, like a real generator object (see __hbc_makeGenerator).
  var proto = {
    next: function (v) { return body(0, v); },
    throw: function (e) { return body(1, e); },
    return: function (v) { return body(2, v); }
  };
  proto[Symbol.iterator] = function () { return this; };
  return Object.create(proto);
}
`,
  ),

  // §8 — an **unmapped** arguments object at every version we target: Hermes
  // does not alias parameters, and emitting a spec-compliant mapped object here
  // would be a bug, not a fix (docs/EQUIVALENCE.md §5.2).
  h(
    "__hbc_arguments",
    `
var __hbc_arguments = (function () {
  // \`make\` is loose with no formal parameters: its arguments object maps no
  // index (so the copy is unmapped) and has a data \`callee\` that is
  // replaced below by the source object's own \`callee\` -- the function
  // itself for a loose original, the throwing accessor for a strict one
  // (review-1110 diamonds, fixture 321).
  var make = function () { return arguments; };
  // Captured once, before any user code: a program that overrides
  // Function.prototype.apply or Object.* must not reach this copy (fixture 220).
  var apply = Reflect.apply;
  var own = Object.getOwnPropertyDescriptor;
  var define = Object.defineProperty;
  // One copy per frame: \`ReifyArguments*\` is a no-op once the function's
  // lazy-arguments register holds the object, so a second reify in the same
  // call (a loop body, an inlined closure, a later branch) must hand back the
  // object the first one made, writes and all (fixture 1270). The frame's own
  // \`arguments\` is one object per call, so it keys the cache.
  var cache = new WeakMap();
  var cacheGet = WeakMap.prototype.get;
  var cacheSet = WeakMap.prototype.set;
  return function (a) {
    var hit = apply(cacheGet, cache, [a]);
    if (hit !== undefined) return hit;
    var c = apply(make, undefined, a);
    var d = own(a, "callee");
    // (In a strict host scope \`make\` is strict and its own \`callee\` is
    // the non-configurable thrower: keep it rather than throw.)
    if (d !== undefined && own(c, "callee").configurable) define(c, "callee", d);
    apply(cacheSet, cache, [a, c]);
    return c;
  };
})();
`,
  ),

  // §8 -- `GetArgumentsLength`/`GetArgumentsPropByVal` do NOT always read the
  // frame's incoming arguments: their last operand is the function's
  // *lazy-arguments register*, which holds `undefined` while the object is
  // still unmaterialised and the reified object once a `ReifyArguments` has
  // run (measured at v84: `function k(m){ arguments[0]='K'; m='M'; return
  // arguments[0]+'|'+m; }` compiles to ReifyArguments r1 / PutByVal /
  // GetArgumentsPropByVal r1, r0, r1 and the real VM prints `K|M`, i.e. the
  // read goes through the written object). Emitting the host `arguments`
  // unconditionally lost every such write (docs/BUGS.md
  // `arity/arguments-aliasing`), so a function that reifies routes its lazy
  // reads through this selector instead.
  h(
    "__hbc_argsLive",
    `
var __hbc_argsLive = function (lazy, raw) { return lazy === undefined ? raw : lazy; };
`,
  ),

  // IteratorBegin/Next/Close. Hermes has a fast path that represents the state
  // of an unmodified array iteration as an integer index, and the helpers
  // reproduce it: it is NOT observationally the same as the ordinary iterator,
  // because the VM never calls %ArrayIteratorPrototype%.next on it (fixture
  // 1293, huntr-1214). Both helpers return `[value, newState]` because the
  // opcodes write two registers.
  // Shared by __hbc_iterBegin and __hbc_b_arraySpread (CallBuiltin's internal
  // arraySpread entry, used to lower array-spread), the two places bytecode
  // requires a value that turned out not to be iterable. docs/BUGS.md
  // `iterable-wording`: an earlier version of this file gave both a V8-style
  // "<value> is not iterable (cannot read property Symbol(Symbol.iterator))"
  // text, on the mistaken assumption (repeated in that BUGS row and the
  // campaign-2 report it came from) that this is "the wording Hermes/V8
  // actually use" -- true only for V8/Node, never checked against a real
  // Hermes VM. Measured directly against three real interpreters
  // (`tools/hermesc/v84/hermes`, `tools/hermesc/v96/hermes`,
  // `tools/hermes-vm/v99/bin/hermes`, agreeing exactly), Hermes's own text
  // carries no value description at all: `null`/`undefined` (GetMethod's
  // ToObject step) get one fixed text each, everything else that lacks a
  // callable `Symbol.iterator` gets one shared text, regardless of whether
  // the source was a spread, a for-of, or a destructuring -- so, unlike the
  // V8 text this replaces, it needs no per-callsite "how would the source
  // expression have read" reasoning at all.
  h(
    "__hbc_notIterable",
    `
function __hbc_notIterable(src) {
  if (src === null) throw new TypeError("Cannot convert null value to object");
  if (src === undefined) throw new TypeError("Cannot convert undefined value to object");
  throw new TypeError("iterator method is not callable");
}
`,
  ),
  h(
    "__hbc_iterBegin",
    `
var __hbc_iterBegin = (function () {
  // Captured before any user code (fixture 1291): the VM calls the iterator
  // method directly, so an overridden Function.prototype.call, Reflect.apply
  // or Symbol must not reach this.
  var apply = Reflect.apply;
  var isArray = Array.isArray;
  var values = Array.prototype.values;
  var iterSym = Symbol.iterator;
  return function (src) {
    var m = src === null || src === undefined ? undefined : src[iterSym];
    // caseIteratorBegin's array fast path (Interpreter-slowpaths.cpp): a real
    // array whose Symbol.iterator is still the original Array.prototype.values
    // is walked by index -- the state is the number 0 and the source stays the
    // array -- so %ArrayIteratorPrototype%.next is never called (fixture 1293).
    if (m === values && isArray(src)) return [0, src];
    if (typeof m !== "function") __hbc_notIterable(src);
    var it = apply(m, src, []);
    if (it === null || (typeof it !== "object" && typeof it !== "function")) throw new TypeError("iterator is not an object");
    return [it, it.next];
  };
})();
`,
    ["__hbc_notIterable"],
  ),
  h(
    "__hbc_iterNext",
    `
var __hbc_iterNext = (function () {
  var apply = Reflect.apply;
  return function (it, next) {
    if (it === undefined) return [undefined, undefined];
    // Index state from the array fast path: \`next\` is the array itself and
    // the length is re-read every step, as caseIteratorNext does.
    if (typeof it === "number") {
      if (it >= next.length) return [undefined, undefined];
      return [next[it], it + 1];
    }
    if (typeof next !== "function") throw new TypeError("'next' method on iterator must be callable");
    var n = apply(next, it, []);
    if (n === null || (typeof n !== "object" && typeof n !== "function")) throw new TypeError("iterator result is not an object");
    if (n.done) return [undefined, undefined];
    return [n.value, it];
  };
})();
`,
  ),
  h(
    "__hbc_iterClose",
    `
var __hbc_iterClose = (function () {
  var apply = Reflect.apply;
  return function (it, ignoreInner) {
    if (it === null || it === undefined || typeof it !== "object") return;
    if (ignoreInner) {
      try {
        var ret0 = it.return;
        if (ret0 !== null && ret0 !== undefined) apply(ret0, it, []);
      } catch (e) { /* IteratorClose(..., true) swallows this */ }
      return;
    }
    var ret = it.return;
    if (ret === null || ret === undefined) return;
    var r = apply(ret, it, []);
    if (r === null || typeof r !== "object") throw new TypeError("iterator.return() did not return an object");
  };
})();
`,
  ),

  // GetPNameList / GetNextPName. `for...in` order and inherited-enumerable
  // filtering are exactly what the enumerator produces, so the list is built
  // with `for...in` itself; `GetNextPName` re-checks existence because a
  // property deleted during the loop must be skipped.
  h(
    "__hbc_pnames",
    `
function __hbc_pnames(o) {
  if (o === null || o === undefined) return undefined;
  var a = [];
  for (var k in Object(o)) a.push(k);
  return a;
}
`,
  ),
  h(
    "__hbc_nextPName",
    `
function __hbc_nextPName(list, obj, i) {
  var o = Object(obj);
  while (i < list.length) {
    var k = list[i++];
    if (k in o) return [k, i];
  }
  return [undefined, i];
}
`,
  ),

  // ---- internal CallBuiltin entries ---------------------------------------
  h(
    "__hbc_b_apply",
    `
function __hbc_b_apply(fn, args, thisVal) {
  if (arguments.length >= 3) return Reflect.apply(fn, thisVal, args);
  return Reflect.construct(fn, args);
}
`,
  ),
  h(
    "__hbc_b_applyWithNewTarget",
    `
function __hbc_b_applyWithNewTarget(fn, args, thisArg, newTarget) {
  // HermesBuiltin.applyWithNewTarget(func, argArray, thisArg, newTarget) --
  // four arguments, and the CallBuiltin lowering passes all four
  // (src/emit/lower.ts). The receiver is unused on the construct path, exactly
  // as in __hbc_b_applyArguments below; measured on
  // 78-class-implicit-derived-ctor (an explicit constructor(...a){super(...a)})
  // at v98/v99, where a three-parameter helper took thisArg as the
  // newTarget and threw "undefined is not a constructor".
  return Reflect.construct(fn, args, newTarget);
}
`,
  ),
  h(
    "__hbc_b_arraySpread",
    `
var __hbc_b_arraySpread = (function () {
  // hermesBuiltinArraySpread (HermesBuiltin.cpp). Elements are *defined* on
  // the fresh target (an Array.prototype index setter never runs); a real
  // array with the original Array.prototype.values is copied by index without
  // touching the array iterator; anything else follows IteratorStep -- next
  // read once, every result checked to be an object (fixture 1292).
  var apply = Reflect.apply;
  var define = Object.defineProperty;
  var isArray = Array.isArray;
  var values = Array.prototype.values;
  var iterSym = Symbol.iterator;
  function put(target, i, v) {
    define(target, i, { value: v, writable: true, enumerable: true, configurable: true });
  }
  return function (target, source, index) {
    var i = index;
    var m = source === null || source === undefined ? undefined : source[iterSym];
    if (m === values && isArray(source)) {
      for (var j = 0; j < source.length; j++) put(target, i++, source[j]);
      return i;
    }
    if (typeof m !== "function") __hbc_notIterable(source);
    var it = apply(m, source, []);
    if (it === null || (typeof it !== "object" && typeof it !== "function")) throw new TypeError("iterator is not an object");
    var next = it.next;
    for (;;) {
      var n = apply(next, it, []);
      if (n === null || (typeof n !== "object" && typeof n !== "function")) throw new TypeError("iterator result is not an object");
      if (n.done) break;
      put(target, i++, n.value);
    }
    return i;
  };
})();
`,
    ["__hbc_notIterable"],
  ),
  h(
    "__hbc_b_copyDataProperties",
    `
var __hbc_b_copyDataProperties = (function () {
  // hermesBuiltinCopyDataProperties *defines* each property on the target
  // (CreateDataProperty), never [[Set]]: an inherited setter must not run and
  // an own "__proto__" key stays an own property (fixture 1290). The
  // reflection functions are captured before any user code.
  var toObject = Object;
  var ownKeys = Reflect.ownKeys;
  var getDesc = Object.getOwnPropertyDescriptor;
  var define = Object.defineProperty;
  return function (target, source, excluded) {
    if (source === null || source === undefined) return target;
    var o = toObject(source);
    var keys = ownKeys(o);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var d = getDesc(o, k);
      if (d === undefined || !d.enumerable) continue;
      // An *own* key of the excluded-keys object (copyDataPropertiesSlowPath_RJS
      // reads its own descriptor): \`k in excluded\` also saw Object.prototype,
      // so "__proto__", "toString" or a user-added Object.prototype key was
      // wrongly dropped from the rest object (fixture 1290).
      if (excluded !== null && excluded !== undefined && getDesc(excluded, k) !== undefined) continue;
      define(target, k, { value: o[k], writable: true, enumerable: true, configurable: true });
    }
    return target;
  };
})();
`,
  ),
  h(
    "__hbc_b_copyRestArgs",
    `
function __hbc_b_copyRestArgs(args, from) {
  var out = [];
  for (var i = from; i < args.length; i++) out.push(args[i]);
  return out;
}
`,
  ),
  h(
    "__hbc_b_ensureObject",
    `
function __hbc_b_ensureObject(v, message) {
  if (v === null || (typeof v !== "object" && typeof v !== "function")) throw new TypeError(message);
  return undefined;
}
`,
  ),
  h(
    "__hbc_b_getMethod",
    `
function __hbc_b_getMethod(o, key) {
  var f = o === null || o === undefined ? undefined : o[key];
  if (f === null || f === undefined) return undefined;
  if (typeof f !== "function") throw new TypeError("is not a function");
  return f;
}
`,
  ),
  // The template object must be the *same* object every time the same tagged
  // template is evaluated, so this one helper keeps a private cache. Raw
  // strings come first and cooked second; `dup` means they coincide (measured
  // on 44-tagged-templates at v94: getTemplateObject(0, false, "a\\\\n",
  // "b\\\\tc", "d", "a\\n", "b\\tc", "d")).
  h(
    "__hbc_b_getTemplateObject",
    `
var __hbc_b_getTemplateObject = (function () {
  var cache = new Map();
  return function (id, dup) {
    var hit = cache.get(id);
    if (hit !== undefined) return hit;
    var strings = Array.prototype.slice.call(arguments, 2);
    var n = dup ? strings.length : strings.length / 2;
    var raw = strings.slice(0, n);
    var cooked = dup ? raw.slice() : strings.slice(n);
    Object.defineProperty(cooked, "raw", { value: Object.freeze(raw) });
    Object.freeze(cooked);
    cache.set(id, cooked);
    return cooked;
  };
})();
`,
  ),
  h(
    "__hbc_b_initRegexNamedGroups",
    `
function __hbc_b_initRegexNamedGroups(re) {
  return re;
}
`,
  ),
  h(
    "__hbc_b_throwTypeError",
    `
function __hbc_b_throwTypeError(message) {
  throw new TypeError(message);
}
`,
  ),
  // Private names (privwm-1213, docs/BUGS.md 2026-11-10 review-1110
  // iife/private; spec 24 section 1.7). One WeakMap per private name: a
  // private field or method brand is not a property, so Proxies never trap,
  // frozen objects can still be stamped (a base constructor's `return o`)
  // and reflection never lists it. Hermes JSObject::getPrivateField /
  // setPrivateField throw a TypeError when the object lacks the name and the
  // interpreter throws for a non-object base first (review-1110, fixture 342).
  h(
    "__hbc_privName",
    `
function __hbc_privName(description) {
  var name = new WeakMap();
  name.description = description;
  return name;
}
`,
  ),
  h(
    "__hbc_privAdd",
    `
function __hbc_privAdd(obj, name, value) {
  if (name.has(obj)) throw new TypeError("Cannot initialize private field twice.");
  name.set(obj, value);
}
`,
  ),
  h(
    "__hbc_privGet",
    `
function __hbc_privGet(obj, name) {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) throw new TypeError("cannot read private property of a non-object");
  if (!name.has(obj)) throw new TypeError("Private property does not exist: " + String(name.description));
  return name.get(obj);
}
`,
  ),
  h(
    "__hbc_privSet",
    `
function __hbc_privSet(obj, name, value) {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) throw new TypeError("cannot write private property of a non-object");
  if (!name.has(obj)) throw new TypeError("Private property does not exist: " + String(name.description));
  name.set(obj, value);
  return value;
}
`,
  ),
  h(
    "__hbc_privIn",
    `
function __hbc_privIn(obj, name) {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) throw new TypeError("right operand of 'in' is not an object");
  return name.has(obj);
}
`,
  ),
  h(
    "__hbc_b_throwReferenceError",
    `
function __hbc_b_throwReferenceError(message) {
  throw new ReferenceError(message);
}
`,
  ),
  h(
    "__hbc_b_silentSetPrototypeOf",
    `
function __hbc_b_silentSetPrototypeOf(o, p) {
  try { Object.setPrototypeOf(o, p); } catch (e) { /* "silent" is the point */ }
  return undefined;
}
`,
  ),
  h(
    "__hbc_b_exportAll",
    `
function __hbc_b_exportAll(target, source) {
  for (var k in source) if (k !== "default") target[k] = source[k];
  return undefined;
}
`,
  ),
  // Async functions: the compiler lowers them to a generator plus a driver
  // intrinsic (`spawnAsync` at v84-v98, `makeAsyncIterator` at v99).
  // `.drive` is the same driver, stepped from inside an `async` shell (async-recovery's
  // BUGS export-boot L1 shell, fixture 1100): the shell's own `await` waits
  // on each yielded value and the shell returns or throws the generator's
  // result itself, so it settles on the source async function's microtask.
  // `next`/`throw` never throw: a generator exception is kept for
  // `result()`, so the shell's catch only ever sees an await rejection.
  // A property of `__hbc_b_spawnAsync` because a pass, not the emitter,
  // introduces the call: no new helper name, no new free name (scoped-check).
  h(
    "__hbc_b_spawnAsync",
    `
function __hbc_b_spawnAsync(fn, thisArg, args) {
  return new Promise(function (resolve, reject) {
    var gen = Reflect.apply(fn, thisArg, args === undefined ? [] : args);
    function step(method, value) {
      var r;
      try {
        r = gen[method](value);
      } catch (e) {
        reject(e);
        return;
      }
      if (r.done) {
        resolve(r.value);
        return;
      }
      Promise.resolve(r.value).then(
        function (v) { step("next", v); },
        function (e) { step("throw", e); }
      );
    }
    step("next", undefined);
  });
}
__hbc_b_spawnAsync.drive = function (fn, thisArg, args) {
  var gen = Reflect.apply(fn, thisArg, args === undefined ? [] : args);
  var d = { done: false, value: undefined, failed: false };
  function step(method, value) {
    var r;
    try {
      r = gen[method](value);
    } catch (e) {
      d.done = true;
      d.failed = true;
      d.value = e;
      return;
    }
    d.done = r.done;
    d.value = r.value;
  }
  d.next = function (v) { step("next", v); };
  d.throw = function (e) { step("throw", e); };
  d.result = function () {
    if (d.failed) throw d.value;
    return d.value;
  };
  step("next", undefined);
  return d;
};
`,
  ),
  h("__hbc_b_makeAsyncIterator", `var __hbc_b_makeAsyncIterator = __hbc_b_spawnAsync;`, ["__hbc_b_spawnAsync"]),
  h(
    "__hbc_b_awaitAsyncGenerator",
    `
function __hbc_b_awaitAsyncGenerator(v) {
  return Promise.resolve(v);
}
`,
  ),
  h(
    "__hbc_b_requireFast",
    `
function __hbc_b_requireFast(id) {
  throw new TypeError("hbc2js: require(" + String(id) + ") is not available outside a Metro host");
}
`,
  ),
  h(
    "__hbc_b_generatorSetDelegated",
    `
function __hbc_b_generatorSetDelegated() {
  __hbc_delegated = true;
  return undefined;
}
`,
    ["__hbc_delegated"],
  ),
  h(
    "__hbc_b_setFunctionName",
    `
function __hbc_b_setFunctionName(fn, name, kind) {
  // HermesBuiltin.setFunctionName(fn, name, kind) -- ES2024 SetFunctionName.
  // \`kind\` is 0 for a plain method, 1 for a getter, 2 for a setter (measured
  // on tests/fixtures/constructs/36-class-getters-setters/v99.obf.hbc, whose
  // two getters pass 1 and whose setter passes 2). A symbol key becomes
  // "[description]", an absent description the empty string.
  var text = typeof name === "symbol" ? (name.description === undefined ? "" : "[" + name.description + "]") : String(name);
  var prefix = kind === 1 ? "get " : kind === 2 ? "set " : "";
  Object.defineProperty(fn, "name", { value: prefix + text, writable: false, enumerable: false, configurable: true });
  return undefined;
}
`,
  ),
  h(
    "__hbc_b_functionPrototypeApply",
    `
function __hbc_b_functionPrototypeApply(fn, thisArg, args) {
  return Function.prototype.apply.call(fn, thisArg, args);
}
`,
  ),
  h(
    "__hbc_b_functionPrototypeCall",
    `
function __hbc_b_functionPrototypeCall(fn) {
  return Function.prototype.apply.call(fn, arguments[1], Array.prototype.slice.call(arguments, 2));
}
`,
  ),
  h(
    "__hbc_b_applyArguments",
    `
function __hbc_b_applyArguments(callerArgs, fn, thisArg, newTarget) {
  // Measured on 33-class-inheritance-super v99 function #7: an implicit derived
  // constructor forwards super(...arguments) as
  // applyArguments(superClass, allocatedThis, new.target).
  if (newTarget !== undefined) return Reflect.construct(fn, Array.prototype.slice.call(callerArgs), newTarget);
  return Reflect.apply(fn, thisArg, callerArgs);
}
`,
  ),
]);

/** Helper sources for `used`, in dependency order, deterministic. */
export function helperPrelude(used: Iterable<string>): { readonly code: string; readonly names: readonly string[] } {
  const want = new Set<string>();
  const visit = (name: string): void => {
    if (want.has(name)) return;
    const helper = HELPERS[name];
    if (helper === undefined) return;
    for (const d of helper.deps) visit(d);
    want.add(name);
  };
  for (const n of [...used].sort()) visit(n);
  const ordered = Object.keys(HELPERS).filter((n) => want.has(n));
  return { code: ordered.map((n) => HELPERS[n]!.source).join("\n"), names: ordered };
}
