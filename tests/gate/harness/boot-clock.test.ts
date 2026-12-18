// D1 of the deterministic boot prelude (docs: src/harness/boot-host/clock.ts).
// Pure unit tests: the JS fragments run in node:vm and are checked against the
// TS sandbox PRNG and the Node-side reference implementation. No Hermes.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { makePrng } from "../../../src/harness/sandbox.ts";
import {
  DEFAULT_DETERMINISM,
  CREEP_AFTER,
  PRNG_JS,
  streamSeed,
  mix32,
  clockPreludeJs,
  runLoopJs,
  RefLoop,
} from "../../../src/harness/boot-host/clock.ts";

function ctxWith(settings = DEFAULT_DETERMINISM, ...extra: string[]): vm.Context {
  const ctx = vm.createContext({});
  vm.runInContext([PRNG_JS, clockPreludeJs(settings), runLoopJs(), ...extra].join("\n;\n"), ctx);
  return ctx;
}
// cross-realm arrays/objects are normalised through JSON so deepEqual compares by value
const ev = (ctx: vm.Context, src: string): unknown => {
  const r = vm.runInContext(src, ctx);
  return r !== null && typeof r === "object" ? JSON.parse(JSON.stringify(r)) : r;
};

test("T1 prng-stream: PRNG_JS equals makePrng(streamSeed(s,k)) for 1000 values", () => {
  for (const s of [0, 7]) {
    for (const k of [0, 1, 2]) {
      const ctx = vm.createContext({});
      vm.runInContext(PRNG_JS, ctx);
      const got = ev(ctx, `var r=__hbcStream(${s},${k}),o=[];for(var i=0;i<1000;i++)o.push(r());o`) as number[];
      const ref = makePrng(streamSeed(s, k));
      for (let i = 0; i < 1000; i++) assert.equal(got[i], ref(), `s=${s} k=${k} i=${i}`);
    }
  }
  // JS-side streamSeed equals TS-side
  const ctx = vm.createContext({});
  vm.runInContext(PRNG_JS, ctx);
  assert.equal(ev(ctx, "__hbcStreamSeed(7,2)"), streamSeed(7, 2));
  // literal pins
  assert.equal(mix32(0), 0x92ca2f0e);
  assert.equal(streamSeed(0, 0), 0x8b789307);
  assert.equal(streamSeed(7, 2), 0xc2f27654);
  assert.equal(streamSeed(0, 1), 0x9805e511);
});

test("T2 prng-streams-independent: extra Math.random draws leave stream 2 unchanged", () => {
  const draw = (extra: number): number[] => {
    const ctx = ctxWith();
    ev(ctx, `for(var i=0;i<${extra};i++)Math.random()`);
    return ev(ctx, "var r2=__hbcStream(0,2),o=[];for(var i=0;i<20;i++)o.push(Math.floor(r2()*256));o") as number[];
  };
  assert.deepEqual(draw(5), draw(0));
  // and Math.random is the seeded stream 0
  const ctx = ctxWith();
  const ref = makePrng(streamSeed(0, 0));
  assert.equal(ev(ctx, "Math.random()"), ref());
});

test("T3 date-proxy", () => {
  const ctx = ctxWith();
  const E = DEFAULT_DETERMINISM.epochMs;
  assert.equal(ev(ctx, "Date.now()"), E);
  assert.equal(ev(ctx, "new Date().getTime()"), E);
  assert.equal(ev(ctx, "new Date(5).getTime()"), 5);
  assert.equal(ev(ctx, "new Date(2020,0,1).getTime()"), ev(ctx, "new (__hbcRealDate)(2020,0,1).getTime()"));
  assert.equal(ev(ctx, "typeof Date()"), "string");
  assert.equal(ev(ctx, "new Date() instanceof Date"), true);
  assert.equal(ev(ctx, "new Date().constructor === Date"), true);
  assert.equal(ev(ctx, "Date.UTC === __hbcRealDate.UTC && Date.parse === __hbcRealDate.parse"), true);
  assert.equal(ev(ctx, "Object.prototype.toString.call(new Date())"), "[object Date]");
  assert.equal(ev(ctx, "function Sub(){}; Sub.prototype=Object.create(Date.prototype); var d=Reflect.construct(Date,[],Sub); d instanceof Sub && Date.prototype.getTime.call(d)===" + E), true);
  assert.equal(ev(ctx, "Date.UTC(2020,0,1)"), Date.UTC(2020, 0, 1));
});

function runAll(ctx: vm.Context): void {
  for (let i = 0; i < 1000; i++) if (ev(ctx, "__hbcSched.step(1e9,1e5)") !== null) return;
  throw new Error("did not drain");
}

test("T4 clock-advances-with-timers", () => {
  const ctx = ctxWith();
  ev(ctx, "var seen=[]; __hbcSched.setTimeout(function(){seen.push(Date.now(),performance.now())},100)");
  runAll(ctx);
  assert.deepEqual(ev(ctx, "seen"), [DEFAULT_DETERMINISM.epochMs + 100, 100]);
  // no time passes while JS runs
  assert.equal(ev(ctx, "var a=performance.now(),b=performance.now();a===b"), true);
});

test("T4b busy-wait creeps after CREEP_AFTER reads, one creep record", () => {
  const ctx = ctxWith(DEFAULT_DETERMINISM, "var creeps=[]; var __hbcOnCreep=function(n){creeps.push(n)};");
  ev(ctx, "var t=Date.now(); while(Date.now()-t<50){}");
  assert.deepEqual(ev(ctx, "creeps.length"), 1);
  assert.equal(ev(ctx, "performance.now()") as number >= 50, true);
  assert.equal(ev(ctx, "performance.now()") as number <= 50 + 2, true);
  assert.equal(CREEP_AFTER, 10000);
});

const SCENARIO = `
  var log=[]; var S=__hbcSched;
  S.setTimeout(function(){log.push('T10')},10);
  S.setTimeout(function(){log.push('T0a')},0);
  S.setTimeout(function(){log.push('T0b')},0);
  S.setImmediate(function(){log.push('imm1');S.setImmediate(function(){log.push('imm3')})});
  S.setImmediate(function(){log.push('imm2')});
  S.setTimeout(function(){log.push('T5')},5);
  var n=0; var iv=S.setInterval(function(){log.push('iv'+(++n)+'@'+S.now()); if(n==3)S.clear(iv)},5);
  S.setTimeout(function(){log.push('T10b')},10);
  S.requestAnimationFrame(function(){log.push('raf@'+S.now())});
`;

test("T6 ties: creation order; re-armed interval sorts after earlier-created timers; JS equals Node reference", () => {
  const ctx = ctxWith();
  ev(ctx, SCENARIO);
  runAll(ctx);
  const got = ev(ctx, "log") as string[];
  assert.deepEqual(got, [
    "imm1", "imm2", "imm3", "T0a", "T0b", "T5", "iv1@5",
    "T10", "T10b", "iv2@10", "iv3@15", "raf@16",
  ]);
  // reference implementation agrees with the fragment on the same scenario
  const L = new RefLoop(DEFAULT_DETERMINISM);
  const ref: string[] = [];
  L.setTimeout(() => ref.push("T10"), 10);
  L.setTimeout(() => ref.push("T0a"), 0);
  L.setTimeout(() => ref.push("T0b"), 0);
  L.setImmediate(() => { ref.push("imm1"); L.setImmediate(() => ref.push("imm3")); });
  L.setImmediate(() => ref.push("imm2"));
  L.setTimeout(() => ref.push("T5"), 5);
  let n = 0;
  const iv = L.setInterval(() => { ref.push(`iv${++n}@${L.now()}`); if (n === 3) L.clear(iv); }, 5);
  L.setTimeout(() => ref.push("T10b"), 10);
  L.requestAnimationFrame(() => ref.push(`raf@${L.now()}`));
  L.runAll();
  assert.deepEqual(got, ref);
});

test("T6b re-armed interval takes a fresh seq", () => {
  const ctx = ctxWith();
  ev(ctx, `var log=[];var S=__hbcSched;var n=0;var iv=S.setInterval(function(){log.push('iv');if(++n==1)S.setTimeout(function(){log.push('t')},5)},10);
    S.setTimeout(function(){log.push('x');S.clear(iv)},20);`);
  runAll(ctx);
  // iv@10 creates t@15; iv re-armed @20 (fresh seq) after x created earlier at @20
  assert.deepEqual(ev(ctx, "log"), ["iv", "t", "x"]);
});

test("T7 non-numeric delays: JS fragment equals reference", () => {
  const delays = ['"100"', "undefined", "NaN", "-5", "Infinity"];
  for (const d of delays) {
    const ctx = ctxWith();
    ev(ctx, `var log=[];var S=__hbcSched;S.setTimeout(function(){log.push('a@'+S.now())},${d});S.setTimeout(function(){log.push('b@'+S.now())},3);
      var n=0;var iv=S.setInterval(function(){if(++n==3)S.clear(iv)},${d});`);
    runAll(ctx);
    const L = new RefLoop(DEFAULT_DETERMINISM);
    const ref: string[] = [];
    const dv = eval(d) as never;
    L.setTimeout(() => ref.push(`a@${L.now()}`), dv);
    L.setTimeout(() => ref.push(`b@${L.now()}`), 3);
    let n = 0;
    const iv = L.setInterval(() => { if (++n === 3) L.clear(iv); }, dv);
    L.runAll();
    assert.deepEqual(ev(ctx, "log"), ref, d);
    assert.equal(typeof ev(ctx, "Date.now()"), "number", d);
  }
  const ctx = ctxWith();
  ev(ctx, `var log=[];__hbcSched.setTimeout(function(){log.push(Date.now())},"100")`);
  runAll(ctx);
  assert.deepEqual(ev(ctx, "log"), [DEFAULT_DETERMINISM.epochMs + 100]);
});

test("T8 requestIdleCallback passes a deterministic IdleDeadline; JS equals reference", () => {
  const ctx = ctxWith();
  ev(ctx, `var got=[];__hbcSched.requestIdleCallback(function(d){got.push([d.didTimeout,d.timeRemaining(),typeof d.timeRemaining,__hbcSched.now()])})`);
  runAll(ctx);
  assert.deepEqual(ev(ctx, "got"), [[false, 50, "function", 16]]);
  const L = new RefLoop(DEFAULT_DETERMINISM);
  const ref: unknown[] = [];
  L.requestIdleCallback((d) => ref.push([d.didTimeout, d.timeRemaining(), "function", L.now()]));
  L.runAll();
  assert.deepEqual(ref, [[false, 50, "function", 16]]);
});

test("T9 setImmediate chain counts toward the step cap, in both", () => {
  const ctx = ctxWith();
  ev(ctx, "var c=0;(function f(){c++;__hbcSched.setImmediate(f)})()");
  let r: unknown = null, i = 0;
  for (; r === null && i < 1000; i++) r = ev(ctx, "__hbcSched.step(1e9,25)");
  assert.equal(r, "step-cap");
  assert.equal(ev(ctx, "c"), 26);
  const L = new RefLoop(DEFAULT_DETERMINISM);
  let c = 0;
  const f = (): void => { c++; L.setImmediate(f); };
  f();
  let rr: string | null = null;
  for (let j = 0; rr === null && j < 1000; j++) rr = L.step(1e9, 25);
  assert.equal(rr, "step-cap");
  assert.equal(c, 26);
});

test("T10 Date.now override and descriptors behave like a real Date", () => {
  const ctx = ctxWith();
  assert.equal(ev(ctx, "Date.now.name"), "now");
  assert.equal(ev(ctx, "Object.getOwnPropertyDescriptor(Date,'now').value()"), DEFAULT_DETERMINISM.epochMs);
  assert.equal(ev(ctx, "Object.getOwnPropertyDescriptor(Date,'now').value === Date.now"), true);
  assert.equal(ev(ctx, "var d=Object.getOwnPropertyDescriptor(Date,'now');d.writable&&d.configurable&&!d.enumerable"), true);
  assert.equal(ev(ctx, "Date.now=function(){return 42};Date.now()"), 42);
  assert.equal(ev(ctx, "Object.getOwnPropertyDescriptor(Date,'now').value()"), 42);
  assert.equal(ev(ctx, "Object.defineProperty(Date,'now',{value:function(){return 7}});Date.now()"), 7);
  assert.equal(ev(ctx, "Object.keys(Date).indexOf('now')"), -1);
});

test("T11 frozen performance still gets the virtual clock, or a host diagnostic", () => {
  const ctx = vm.createContext({});
  vm.runInContext("globalThis.performance=Object.freeze({now:function(){return 123456}})", ctx);
  vm.runInContext([PRNG_JS, clockPreludeJs(DEFAULT_DETERMINISM), runLoopJs()].join("\n;\n"), ctx);
  assert.equal(ev(ctx, "performance.now()"), 0);
  // not even redefinable: a diagnostic is reported
  const ctx2 = vm.createContext({});
  vm.runInContext(
    "var diags=[];var __hbcOnDiag=function(m){diags.push(m)};Object.defineProperty(globalThis,'performance',{value:Object.freeze({now:function(){return 9}}),writable:false,configurable:false})",
    ctx2,
  );
  vm.runInContext([PRNG_JS, clockPreludeJs(DEFAULT_DETERMINISM), runLoopJs()].join("\n;\n"), ctx2);
  assert.deepEqual(ev(ctx2, "diags"), ["performance.now not virtualised"]);
});
