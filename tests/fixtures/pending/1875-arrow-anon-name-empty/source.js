// An arrow in a position without NamedEvaluation (member assignment, array
// element) has `.name` "" (split out of 1874-arrow-name; RED under the
// docs/BUGS.md hunt10-1214 row "A function the source leaves anonymous gets a
// non-empty .name", same root cause as pending/1090-anon-fn-name-empty).
var o = {};
o.k = () => {};
print("member", JSON.stringify(o.k.name));

print("element", JSON.stringify([() => 1][0].name));

print("fallback", o.k.name || "anon", [() => 1][0].name || "anon");
