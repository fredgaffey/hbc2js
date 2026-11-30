// literal-forms sites inside a labeled block whose body breaks out to its
// own label: the stmt list the pass sees is the label's body, which only
// parses inside `L: { ... }`. Regression for the refusal census's
// "after does not parse" (litforms-1130).
function classify(x, s) {
  var out = 'none';
  outer: {
    if (s.length > 3) break outer;
    if (/^[a-z]+$/i.test(s)) out = 'word';
    if (typeof x !== 'number') out += ':nonnum';
    if (x === null || typeof x === 'object') out += ':obj';
    if (s === 'q') break outer;
    out += '!';
  }
  return out;
}
print(classify(1, 'ab'));
print(classify(null, 'ab'));
print(classify({}, '12'));
print(classify('z', 'q'));
print(classify(2, 'abcdef'));
