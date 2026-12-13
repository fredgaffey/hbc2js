// Rest parameters on non-statement function forms: an arrow, an
// object-literal method, a function expression, and a nested arrow.
const arrowRest = (first, ...others) => first + '[' + others.join(';') + ']';
print(arrowRest('x', 'y', 'z'));

const obj = {
  gather(...vals) {
    return vals.reverse().join('');
  },
};
print(obj.gather('a', 'b', 'c'));

const fexpr = function (a, b, ...tail) {
  return a + b + tail.length;
};
print(fexpr(1, 2, 3, 4, 5));

function outer(x) {
  const inner = (...ys) => x + ys.length;
  return inner(1, 2);
}
print(outer(10));

let total = 0;
print([[1, 2], [3]].map((...pair) => pair.length + total++).join(','));
for (let i = 0; i < 2; i++) {
  const bound = (...zs) => i + zs.length;
  print(bound('p', 'q'));
}
