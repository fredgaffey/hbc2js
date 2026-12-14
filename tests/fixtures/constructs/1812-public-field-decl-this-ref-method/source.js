// public-fields: an initialiser reading `this` stops the prefix (rule L4),
// 1802 with a method. hermesc seeds all keys first, so the VM sees "a|b|c"
// where real field declarations would give "a"; the output must keep it.
function note(t, v) { print(t); return v; }
class C {
  a = 1;
  b = Object.keys(this).join("|");
  c = note("c", 3);
  get both() { return this.b + "/" + this.c; }
}
var c = new C();
print(c.b, c.c, c.both);
