// huntk-1214 (fixture 1241): a top-level `var` is a non-configurable property
// of the global object (DeclareGlobalVar), so `delete` on it returns false and
// the binding survives. The emitter declares it with a plain store
// (`globalThis.x = undefined`), which makes a configurable property that
// `delete` removes.
var declaredG = 1;
implicitG = 2;
print(delete declaredG, delete implicitG);
print(typeof declaredG, typeof implicitG);
function viaGlobalObject() {
  return [delete globalThis.declaredG, typeof declaredG, Object.getOwnPropertyDescriptor(globalThis, 'declaredG').configurable].join(',');
}
print(viaGlobalObject());
