// An arrow function and an object-literal shorthand method are not
// constructible: `new` throws TypeError and neither has a .prototype.
// A plain function expression is the control: it is constructible.
function probe(label, fn) {
  var made;
  try {
    new fn();
    made = "constructed";
  } catch (e) {
    made = e instanceof TypeError ? "TypeError" : "other";
  }
  print(label, made, "prototype" in fn, fn.length);
}

const f = () => 1;
probe("arrow", f);
print("arrow call", f());

const g = (a, b) => a + b;
probe("arrow2", g);
print("arrow2 call", g(2, 3));

const obj = {
  m() {
    return 1;
  },
  n(x) {
    return x * 2;
  },
};
probe("method", obj.m);
probe("method2", obj.n);
print("method call", obj.m(), obj.n(4));

const plain = function (a) {
  return a;
};
probe("plain", plain);

var list = [1, 2, 3].map((x) => x + 1);
print("map", list.join(","));

// Own-property probe (arrows-as-arrows open item 1): an arrow has no own
// `prototype`; a printed `function` would.
print("own", "prototype" in f, Object.getOwnPropertyNames(f).join());
print("own2", "prototype" in g, Object.getOwnPropertyNames(g).join());
print("ownm", "prototype" in obj.m, Object.getOwnPropertyNames(obj.m).join());
