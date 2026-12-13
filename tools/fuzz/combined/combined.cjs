// Combined random-program generator: mixes control flow / generators / destructuring,
// exception-heavy try/catch/finally, and closures / classes / defaults inside ONE function.
// usage: node combined.cjs <seed> [cls|nocls] [nfuncs] [onlyK]
//   cls   : function containers may be class methods (private fields, super, static) — HBC 98/99
//   onlyK : emit only function k (same random stream), for reduction
// Output prints with the Hermes `print` global (shimmed to console.log under node).
"use strict";
var seed = +process.argv[2] || 1;
var CLS = (process.argv[3] || "nocls") === "cls";
var N = +process.argv[4] || 8;
var ONLY = process.argv[5] === undefined ? -1 : +process.argv[5];
function rnd(n) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 4) % n; }
function pick(a) { return a[rnd(a.length)]; }
var V = ["a", "b", "c", "d"];
var cnt = 0, uid = 0;
// TH: `this` refers to the class instance here (class method body or arrow inside it)
var TH = false;
function leaf() {
  switch (rnd(TH ? 14 : 11)) {
    case 0: case 1: return pick(V);
    case 2: return `t(${cnt++}, ${pick(V)})`;
    case 3: return `f(${cnt++}, ${pick(V)})`;
    case 4: return `o.${pick(["p", "q"])}`;
    case 5: return `o.r?.${pick(["p", "q"])}`;
    case 6: return `(${pick(V)} = f(${cnt++}, ${rnd(4) - 1}))`;
    case 7: return pick(["0", "1", "null", "undefined", "''", "'s'"]);
    case 8: return `${pick(V)}++`;
    case 9: return `!${pick(V)}`;
    case 10: return `[${pick(V)}, t(${cnt++}, ${rnd(3)})].length`;
    case 11: return `this.#h`;
    case 12: return `this.x`;
    default: return `super.m(${pick(V)})`;
  }
}
function ex(d) {
  if (d <= 0 || rnd(3) === 0) return leaf();
  switch (rnd(9)) {
    case 0: return `(${ex(d - 1)} && ${ex(d - 1)})`;
    case 1: return `(${ex(d - 1)} || ${ex(d - 1)})`;
    case 2: return `(${ex(d - 1)} ?? ${ex(d - 1)})`;
    case 3: return `(${ex(d - 1)} ? ${ex(d - 1)} : ${ex(d - 1)})`;
    case 4: return `(${ex(d - 1)}, ${ex(d - 1)})`;
    case 5: return `(${ex(d - 1)} + ${ex(d - 1)})`;
    case 6: return `{ x: ${ex(d - 1)}, y: t(${cnt++}, ${pick(V)}) }.${pick(["x", "y"])}`;
    case 7: return `[${ex(d - 1)}, ${ex(d - 1)}][${rnd(2)}]`;
    default: return `(${pick(V)} ${pick(["||=", "&&=", "??=", "+=", "="])} ${ex(d - 1)})`;
  }
}
function cond() { return pick([ex(1), `${pick(V)} > ${rnd(4)}`, `(${ex(1)}) % 2`, `t(${cnt++}, ${pick(V)}) & 1`]); }
// ctx: gy (yield allowed), loops, labels (breakable), ll (continuable), sw (in switch)
function sub(ctx, o) { return Object.assign({}, ctx, o); }
function yex(ctx) { return ctx.gy && rnd(3) === 0 ? `(yield ${ex(1)})` : ex(1); }
function jump(ctx) {
  var opts = [`return "R" + ${ex(1)};`, `throw ${pick([`"X" + ${ex(1)}`, `new Error("M" + ${pick(V)})`, pick(V)])};`];
  if (ctx.loops > 0 || ctx.sw) opts.push("break;");
  if (ctx.loops > 0) opts.push("continue;");
  if (ctx.labels.length) opts.push(`break ${pick(ctx.labels)};`);
  if (ctx.ll.length) opts.push(`continue ${pick(ctx.ll)};`);
  return pick(opts);
}
function simple(ctx) {
  switch (rnd(ctx.gy ? 8 : 6)) {
    case 0: case 1: return `${pick(V)} = ${ex(2)};`;
    case 2: return `r.push(${yex(ctx)});`;
    case 3: return `if (${cond()}) ${jump(ctx)}`;
    case 4: return `r.push(${pick(V)}, ${pick(V)});`;
    case 5: return `${pick(V)} = t(${cnt++}, ${ex(1)});`;
    case 6: return `${pick(V)} = yield ${ex(1)};`;
    default: return `r.push(yield ${pick(V)});`;
  }
}
function stmts(d, ctx, k) { var s = []; for (var i = 0; i < k; i++) s.push(stmt(d, ctx)); return s.join(" "); }
function blk(d, ctx) { return d >= 3 ? simple(ctx) : stmts(d + 1, ctx, 1 + rnd(2)); }
// a closure body never yields and (for `function`) never sees the class `this`
function closure(arrow) {
  var save = TH; if (!arrow) TH = false;
  var s = arrow ? `() => (${ex(1)})` : `function () { return ${ex(1)}; }`;
  TH = save; return s;
}
function stmt(d, ctx) {
  if (d >= 3) return simple(ctx);
  var u = uid++, e = "e" + u;
  var loop = (o) => sub(ctx, Object.assign({ loops: ctx.loops + 1, sw: false }, o));
  switch (rnd(30)) {
    // ---- exceptions (gen3) ----
    case 0: return `try { ${blk(d, ctx)} } catch (${e}) { r.push("c", ${e}); ${blk(d, ctx)} }`;
    case 1: return `try { ${blk(d, ctx)} } finally { r.push("f"); ${rnd(2) ? `if (${cond()}) ${jump(ctx)}` : blk(d, ctx)} }`;
    case 2: return `try { ${blk(d, ctx)} } catch (${e}) { r.push("c", ${e}); ${blk(d, ctx)} } finally { r.push("F", ${pick(V)}); ${blk(d, ctx)} }`;
    case 3: return `try { ${blk(d, ctx)} } catch (${e}) { r.push("rt"); if (${cond()}) throw ${e}; ${pick(V)} = ${e}; }`;
    case 4: return `try { try { ${blk(d, ctx)} } catch (${e}) { ${pick(V)} = ${e}; throw "Y" + ${pick(V)}; } finally { ${pick(V)} = ${yex(ctx)}; } } catch (${e}y) { r.push("y", ${e}y, ${pick(V)}); }`;
    case 5: return `try { ${blk(d, ctx)} } finally { r.push("fr"); if (${cond()}) return "FR" + ${pick(V)}; }`;
    case 6: return `try { ${blk(d, ctx)} } catch { r.push("nb"); ${blk(d, ctx)} }`;
    // ---- loops (gen1/gen3) ----
    case 7: { var l = "L" + u, c2 = loop({ ll: ctx.ll.concat([l]), labels: ctx.labels.concat([l]) });
      return `${l}: for (var i${u} = 0; i${u} < 3; i${u}++) { r.push("i", i${u}); ${blk(d, c2)} }`; }
    case 8: { var c3 = loop({ ll: [] }); return `var n${u} = 0; while (n${u}++ < 3) { ${blk(d, c3)} if (${cond()}) ${jump(c3)} }`; }
    case 9: { var c5 = loop({ ll: [] });
      return `var m${u} = 0; do { try { ${blk(d, c5)} if (${cond()}) continue; } finally { r.push("df", m${u}); } } while (++m${u} < 3);`; }
    case 10: { var c6 = loop({ ll: [] });
      return `for (${pick(["var", "let", "const"])} q${u} of [${pick(V)}, ${ex(1)}]) { try { r.push(q${u}); ${blk(d, c6)} } catch (${e}) { r.push("fo", ${e}); if (${cond()}) break; } }`; }
    case 11: { var c7 = loop({ ll: [] });
      return `for (var k${u} in { ${pick(["p", "zz"])}: ${ex(1)}, q${u}: ${ex(1)}, w: ${ex(1)} }) { r.push("in", k${u}); if (${ex(1)}) ${pick(["continue", "break"])}; ${blk(d, c7)} }`; }
    case 12: { var ol = "ol" + u, c8 = loop({ ll: ctx.ll.concat([ol]), labels: ctx.labels.concat([ol]) });
      return `${ol}: for (var i${u} = 0; i${u} < 3; i${u}++) { for (var m${u} = 0; m${u} < 2; m${u}++) { if (${ex(1)}) continue ${ol}; if (${ex(1)}) break; r.push(i${u}, m${u}); ${blk(d, c8)} } r.push("o", i${u}); }`; }
    case 13: { var sw = sub(ctx, { sw: true });
      return `try { switch (${ex(1)} % 4) { case 0: ${blk(d, sw)} case 1: r.push("s1"); ${blk(d, sw)} break; case ${rnd(2) + 2}: ${blk(d, sw)} default: ${pick(V)} = ${ex(1)}; } } catch (${e}) { r.push("cs", ${e}); }`; }
    case 14: { var lb = "B" + u, c4 = sub(ctx, { labels: ctx.labels.concat([lb]) });
      return `${lb}: { ${blk(d, c4)} try { ${blk(d, c4)} } catch (${e}) { r.push("lb", ${e}); if (${cond()}) break ${lb}; ${blk(d, c4)} } r.push("after${lb}"); }`; }
    // ---- destructuring (gen1) ----
    case 15: return `var [p${u} = ${ex(1)}, , q${u} = ${yex(ctx)}, ...s${u}] = [${ex(1)}, ${ex(1)}, ${ex(1)}${rnd(2) ? ", " + ex(1) : ""}]; r.push(p${u}, q${u}, s${u}.length);`;
    case 16: return `var { p: p${u} = ${ex(1)}, q: q${u} = ${ex(1)}, r: { p: z${u} = ${ex(1)} } = {}, ...w${u} } = o; r.push(p${u}, q${u}, z${u}, Object.keys(w${u}).join());`;
    case 17: return `[${pick(V)}, ${pick(V)} = ${ex(1)}] = [${ex(1)}${rnd(2) ? ", " + ex(1) : ""}];`;
    case 18: return `({ p: ${pick(V)}, w: ${pick(V)} = ${ex(1)} } = { p: ${ex(1)}${rnd(2) ? ", w: " + ex(1) : ""} });`;
    // ---- closures (gen2) ----
    case 19: { var kind = pick(["let", "var", "const-of"]);
      var hdr = kind === "let" ? `for (let i = 0; i < 3; i++)` : kind === "var" ? `for (var i = 0; i < 3; i++)` : `for (const i of [0, 1, 2])`;
      var inner = pick([`let j = i * 2 + ${rnd(3)};`, `var j = ${ex(1)};`, `let j = ${ex(1)}; if (i === 1) continue;`, `let j = i; try { j += t(${cnt++}, 1); } catch (${e}) { j = ${e}; }`]);
      var cap = pick([`() => i + "/" + S(j)`, `function () { return [i, j, ${pick(V)}].map(S).join("|"); }`, `(x = i) => x + S(j)`]);
      return `var F${u} = []; ${hdr} { ${inner} F${u}.push(${cap}); ${rnd(2) ? `${pick(V)} = ${ex(1)};` : ""} } r.push(F${u}.map(F => F()).join());`; }
    case 20: return `var h${u} = ${closure(rnd(2))}; try { ${blk(d, ctx)} } catch (${e}) { r.push("hc", ${e}); } finally { r.push(S(h${u}())); }`;
    case 21: return `var A${u} = (x, y = x ?? ${leaf()}, [z = y, ...w] = [${pick(V)}]) => [x, y, z, w.length].map(S).join("~"); r.push(A${u}(${leaf()}), A${u}(${leaf()}, undefined, [${leaf()}]));`;
    case 22: return `r.push(((...xs) => xs.length + ":" + xs.map(S).join("."))(${leaf()}, ...[${leaf()}, ${leaf()}], ${leaf()}));`;
    case 23: return `var C${u} = (() => { let k = ${ex(1)}; return { get: () => k, set: v => (k = v) }; })(); C${u}.set(${ex(1)}); r.push(C${u}.get());`;
    // ---- generator-only ----
    case 24: if (ctx.gy) return `try { ${blk(d, ctx)} } finally { r.push("fin"); ${pick(V)} = yield ${ex(1)}; }`; return simple(ctx);
    case 25: if (ctx.gy) return `for (var y${u} = 0; y${u} < 2; y${u}++) { try { if (${ex(1)}) r.push(yield y${u}); else ${pick(V)} = yield ${ex(1)}; } catch (${e}) { r.push("yc", ${e}); ${rnd(2) ? "break;" : ""} } }`; return simple(ctx);
    case 26: if (ctx.gy) return `r.push(yield* [${leaf()}, ${leaf()}]);`; return simple(ctx);
    default: return simple(ctx);
  }
}
var out = [
  rnd(2) ? `"use strict";` : "",
  `if (typeof print !== "function") globalThis.print = console.log;`,
  `var L = [], K = 1; function t(i, v) { L.push(i); K = (K * 7 + i) % 101; if (K % 5 === 0) throw "T" + i; return v; }`,
  `function f(i, v) { L.push(i); return v; }`,
  `function S(v) { return v === undefined ? "u" : v === null ? "n" : typeof v === "function" ? "fn" : v instanceof Error ? "Err:" + v.message : Array.isArray(v) ? "[" + v.map(S).join() + "]" : typeof v === "object" ? "o" : String(v); }`,
];
var tail = `return r.map(S).join() + ";" + [a, b, c, d, o.p, o.q].map(S).join();`;
var names = [];
function driver(callee) {
  var drv = [];
  for (var q = 0; q < 1 + rnd(4); q++) drv.push(`st = it.next(${q ? leaf() : ""}); log.push(S(st.value), st.done);`);
  var fin = rnd(3);
  if (fin === 1) drv.push(`try { st = it.throw(${pick(V)}); log.push("T", S(st.value), st.done); } catch (e) { log.push("X", S(e)); }`);
  if (fin === 2) drv.push(`st = it.return(${pick(V)}); log.push("R", S(st.value), st.done);`);
  drv.push(`for (var z = 0; z < 30; z++) { st = it.next(z); log.push(S(st.value)); if (st.done) break; }`);
  return `var it = ${callee}, log = [], st; ${drv.join(" ")} return log.join();`;
}
for (var k = 0; k < N; k++) {
  var isGen = rnd(3) === 0;
  var asCls = CLS && rnd(2) === 0;
  var ctx = { gy: isGen, loops: 0, labels: [], ll: [], sw: false };
  TH = asCls;
  var params = pick(["a, b, c, d, o", "a, b = a ?? 7, c, d, o = {}", "a, b, c = f(" + (cnt++) + ", b), d = (() => a)(), o"]);
  var pre = `var r = []; ${rnd(2) ? "var h = () => [a, c]; r.push(h().length);" : ""}`;
  var body = `${pre} ${stmts(0, ctx, 2 + rnd(3))} ${tail}`;
  TH = false;
  var code;
  if (asCls) {
    code = `class C${k}B { m(v) { return "B" + S(v); } } ` +
      `class C${k} extends C${k}B { #h = ${pick(["0", "1", "null", "'s'"])}; x = f(${cnt++}, ${rnd(3)}); static s = ${rnd(5)}; ${isGen ? "*" : ""}run(${params}) { ${body} } } ` +
      `function g${k}(a, b, c, d, o) { var inst = new C${k}(); ${isGen ? driver(`inst.run(a, b, c, d, o)`) : "return inst.run(a, b, c, d, o);"} }`;
  } else if (isGen) {
    code = `function* G${k}(${params}) { ${body} } function g${k}(a, b, c, d, o) { ${driver(`G${k}(a, b, c, d, o)`)} }`;
  } else {
    code = `function g${k}(${params}) { ${body} }`;
  }
  if (ONLY < 0 || ONLY === k) { out.push(code); names.push(k); }
}
out.push(`var GS = [${names.map((k) => "[" + k + ", g" + k + "]").join()}]; var res = []; var args = [[0, 1, null, undefined], [1, 2, 0, ''], [2, 0, 3, 2], [undefined, 's', 1, 0]];`);
out.push(`for (var G of GS) for (var A of args) { L.length = 0; K = 1; var v; try { v = G[1](A[0], A[1], A[2], A[3], { p: A[1], q: null, r: { p: 1 } }); } catch (e) { v = "E" + (e && e.constructor ? e.constructor.name : S(e)) + ":" + S(e); } res.push(G[0] + ":" + v + " |" + L.join()); }`);
out.push(`print(res.join("\\n"));`);
console.log(out.join("\n"));
