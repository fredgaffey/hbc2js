// hunte-1214: a case-constant register stored for the first switch's compare
// chain (`r = 1; if (r === d) ...`) is reused, without a new store, by a
// later compare against the SAME discriminant outside the chain (a second
// switch whose only case is the same constant). Dropping the store as "fed
// only to compares" left that later compare reading an unset register.
function j(d) {
  var o = '';
  switch (d) { case 1: o += '1'; case 2: o += '2'; default: o += 'D'; }
  switch (d) { default: o += 'D2'; break; case 1: o += 'x'; }
  return o;
}
function k(d) {
  var o = '';
  switch (d) { case 1: o += 'a'; break; case 2: o += 'b'; break; default: o += 'c'; }
  if (d === 1) o += '!';
  return o;
}
function m(d) {
  var o = 0;
  switch (d) { case 3: o += 1; case 4: o += 2; break; default: o += 4; }
  switch (d) { case 3: o += 8; break; default: o += 16; }
  return o;
}
var out = [];
for (var n = 0; n < 6; n++) out.push(n + ':' + j(n) + '/' + k(n) + '/' + m(n));
print(out.join(' '));
