// gen2-1214 (random class/closure generator, seed 1 nocls): HBC 84/94/96
// count parameters in the function header only up to the first default (or
// destructuring default), so a rest element after a default is NOT counted,
// while a rest element after plain parameters is. The emitter always
// subtracted the rest slot when it saw `copyRestArgs`, so
// `function f2(a, b = 1, ...c)` decompiled with no parameters and
// `f2.length` printed 0 instead of 1.
"use strict";
function f1(a, ...c) { return c.length; }
function f2(a, b = 1, ...c) { return [a, b, c.length].join("."); }
function f3(a, b = 1) { return a + b; }
function f5(a, { b }, ...c) { return b + c.length; }
function f6(a, [b] = [4], ...c) { return a + b + c.length; }
function f7(...c) { return c.length; }
function f8(a, b, ...c) { return a + b + c.length; }
function f9(a, b = a, c, ...d) { return [a, b, c, d.length].join("."); }
var fs = [f1, f2, f3, f5, f6, f7, f8, f9];
var out = fs.map(function (f) { return f.length; }).join(",");
out += ";" + f2(1) + "|" + f2(1, 2, 3, 4) + "|" + f6(1) + "|" + f9(2, undefined, 3, 4, 5) + "|" + f5(0, { b: 2 }, 1);
(typeof print === "function" ? print : console.log)(out);
