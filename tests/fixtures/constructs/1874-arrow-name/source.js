// `.name` of arrows follows NamedEvaluation (const, object key, default
// parameter, assignment, nested const).
const f = () => {};
print("const", f.name);

print("literal", ({ k: () => {} }).k.name);

function d(p = () => {}) {
  return p.name;
}
print("default", d());

let v;
v = (x) => x;
print("assign", v.name);

var arr = [(x) => x * 2];
print("array", arr[0](4), arr.map((g) => g.length).join(","));

function outer() {
  const inner = (a, b) => a - b;
  return inner.name + inner.length + inner(5, 2);
}
print("outer", outer());
