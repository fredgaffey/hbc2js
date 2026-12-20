// public-fields: an initialiser reading `this` stops the prefix (rule L4).
// hermesc seeds all keys first, so the VM sees "a|b|c" where real field
// declarations would give "a"; the decompiled output must keep the VM's.
function note(t, v) { print(t); return v; }
class C {
  a = 1;
  b = Object.keys(this).join("|");
  c = note("c", 3);
}
var c = new C();
print(c.b, c.c);
