// huntj-1214: a top-level `var __proto__` declares an OWN data property on the
// global object (DeclareGlobalVar). The emitter spelled the declaration as
// `globalThis.__proto__ = undefined`, which runs the inherited
// Object.prototype.__proto__ setter instead, so no own binding was created and
// the later store `globalThis.__proto__ = v` replaced the global object's
// prototype (a TypeError on v99, where that prototype is immutable).
var __proto__ = { tag: 1 };
print(Object.prototype.hasOwnProperty.call(globalThis, "__proto__"), __proto__.tag);
print(typeof globalThis.tag);
var o = {};
o.p = __proto__;
print(Object.keys(globalThis).indexOf("__proto__") >= 0, o.p.tag);
__proto__ = 5;
print(__proto__, typeof globalThis.tag);
