// 640: a template literal folded inside a branch whose register numbers the
// frame reuses afterwards (ladder census 2026-11-30: ~235 surviving
// `concat = __hbc_HermesInternal.concat` spills on a real app). The callee
// spill and the chunk-string loads that fed the template are dead, but only
// per register *web*: the same register is read again later, so the
// whole-register dead-store test before `reg-split` cannot prove it.
function describe(arr, limit) {
  var out;
  if (arr.length >= limit) {
    out = `[ ... array with ${arr.length} values ... ]`;
  } else {
    var parts = [];
    for (var i = 0; i < arr.length; i++) parts.push(String(arr[i]));
    out = "[" + parts.join(", ") + "]";
  }
  return out + "!";
}
function blobUrl(host, base, path) {
  var u = base;
  if (host) {
    u = base + `//${host}/`;
  } else if (path) {
    u = path.slice(1) + base;
  }
  for (var k = 0; k < 2; k++) u = u + "/" + k;
  return u;
}
function label(level, msg, sink) {
  var line = null;
  switch (level) {
    case 1: line = `${level} ${msg}`; break;
    case 2: line = msg + "?"; break;
    default: line = String(level * 2);
  }
  sink.push(line, " " + level);
  return sink.length;
}
// negative twin: a getter named `concat` read into a reused register must survive.
var hits = 0;
var holder = { get concat() { hits++; return 1; } };
function touch(o, n) {
  var c;
  if (n) { c = o.concat; c = n + 1; } else { c = 2; }
  return c * 3;
}
print(describe([1, 2, 3], 2), describe([1, 2], 5));
print(blobUrl("h", "b", null), blobUrl(null, "b", "xyz"), blobUrl(null, "b", null));
var s = [];
print(label(1, "m", s), label(2, "n", s), label(3, "o", s), s.join("|"));
print(touch(holder, 4), touch(holder, 0), hits);
