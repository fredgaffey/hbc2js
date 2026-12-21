// huntk-1214 (fixture 1240): in strict code an assignment to an undeclared
// global compiles to TryPutById, which throws ReferenceError when the global
// object has no such property. The emitter lowered it like a plain PutById, so
// the decompiled store silently created the global instead of throwing.
function setStrict(v) {
  'use strict';
  try {
    undeclaredStrictVar = v;
    return 'stored ' + v;
  } catch (e) {
    return e.constructor.name + ': ' + e.message;
  }
}
function setLoose(v) {
  laterLooseVar = v;
  return typeof laterLooseVar;
}
var declaredGlobal = 1;
function setDeclared(v) {
  'use strict';
  declaredGlobal = v;
  return declaredGlobal;
}
print(setStrict(1));
print(typeof undeclaredStrictVar);
print(setDeclared(5));
print(setLoose(2), setStrict(3));
globalThis.undeclaredStrictVar = 0;
print(setStrict(4), undeclaredStrictVar);
