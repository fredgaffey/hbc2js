// Sweep 2026-11-30 FREE:<name> clusters. A name the source reads or writes
// without declaring it compiles to a global-object access (`GetGlobalObject`
// + `TryGetById` / `PutByIdLoose`), and the decompiler prints it back as the
// same bare name. Host globals the checker's list did not know (`Node`,
// `IDBKeyRange`, `requestIdleCallback`, React Native's host enums) were
// reported as FREE identifiers although the output is faithful.
function probe(read) {
  try {
    return String(read());
  } catch (e) {
    return e instanceof ReferenceError ? "ReferenceError" : "other";
  }
}
function hostReads() {
  var out = [];
  out.push(probe(function () { return IDBKeyRange.only(1); }));
  out.push(probe(function () { return Node.DOCUMENT_POSITION_DISCONNECTED; }));
  out.push(probe(function () { return requestIdleCallback(function () {}); }));
  return out.join(",");
}
function hostEnum(mode) {
  globalThis.HostViewMode = { cast: function (m) { return m * 2; }, Hidden: 2 };
  var cast = HostViewMode.cast(mode);
  return cast === HostViewMode.Hidden * 2 ? "hidden" : "visible:" + cast;
}
function sloppyWrite(n) {
  implicitTotal = 0;
  for (var i = 0; i < n; i++) implicitTotal += i;
  return implicitTotal;
}
print(hostReads());
print(hostEnum(2));
print(hostEnum(1));
print(sloppyWrite(4));
print(typeof implicitTotal);
