// Minimal HBC 90 parse fixture (RN 0.71 hermesc). Exercises closures, arguments,
// BigInt, regexps, switch, try/catch, async and generators.
var big = 12345678901234567890n;
function sum() {
  var t = 0;
  for (var i = 0; i < arguments.length; i++) t += arguments[i];
  return t;
}
function classify(x) {
  switch (x) {
    case 0: return "zero";
    case 1: return "one";
    case 2: return "two";
    case 3: return "three";
    default: return /^[a-z]+$/i.test(String(x)) ? "word" : "other";
  }
}
function* gen(n) { for (var i = 0; i < n; i++) yield i * 2; }
async function later(v) { return await Promise.resolve(v); }
function counter() { var c = 0; return function () { return ++c; }; }
try { throw new Error(classify(sum(1, 2))); } catch (e) { print(e.message); }
var next = counter(); next();
print(big + 1n, next(), Array.from(gen(3)).join(","));
later(4).then(function (v) { print(v); });
