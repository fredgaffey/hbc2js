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
