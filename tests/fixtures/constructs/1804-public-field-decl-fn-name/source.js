// public-fields: a field initialiser names an anonymous function after its
// key (NamedEvaluation); rule L5.
class C {
  f = function () {};
  g = () => 1;
  h = class {};
  named = function own() {};
}
var c = new C();
print(c.f.name, c.g.name, c.h.name, c.named.name);
