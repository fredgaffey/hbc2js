// T12 (spec-ui-crawler §7.5 mechanism 2): signed-in state seed (state-seed/1). Pure ES5.
// Needs __hbcCrawlAuthSynth defined earlier in the same scope. No real value is ever copied from a snapshot.
var __hbcCrawlStateSeed = (function () {
  var TOKEN_RE = /token|jwt|auth|session|credential/i;
  var USER_RE = /user|profile|account/i;

  function words(key) { // camel / separator split, lowercased
    return String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ").toLowerCase().split(/\s+/);
  }

  function isMe(key) {
    var w = words(key), i;
    for (i = 0; i < w.length; i++) { if (w[i] === "me") return true; }
    return false;
  }

  // kind: undefined (empty read) | "string" | "number" | "boolean" | "null"
  function fakeFor(key, kind, epochMs) {
    var A = __hbcCrawlAuthSynth;
    if (kind === "null") return null;
    if (kind === "number") return "0";
    if (kind === "boolean") return "false";
    if (TOKEN_RE.test(key)) return A.jwt(epochMs);
    if (USER_RE.test(key) || isMe(key)) return JSON.stringify(A.user());
    return kind === "string" ? "x" : null;
  }

  function kindOf(v) {
    if (typeof v === "string") return "string";
    if (typeof v === "number") return "number";
    if (typeof v === "boolean") return "boolean";
    return "null"; // null or {unavailable:true}
  }

  function sortedKeys(o) {
    var k, out = [];
    for (k in o) { if (Object.prototype.hasOwnProperty.call(o, k)) out.push(k); }
    return out.sort();
  }

  // input: {epochMs?, emptyReads?: {store: [key,...]}, snapshot?: state-snapshot/1}. A snapshot wins when given.
  function generate(input) {
    var epochMs = input && typeof input.epochMs === "number" ? input.epochMs : __hbcCrawlAuthSynth.DEFAULT_EPOCH_MS;
    var stores = {}, names, keys, i, j, st, src, fromSnap = !!(input && input.snapshot);
    src = fromSnap ? input.snapshot.stores : (input && input.emptyReads) || {};
    names = sortedKeys(src);
    for (i = 0; i < names.length; i++) {
      st = {};
      if (fromSnap) {
        keys = sortedKeys(src[names[i]]);
        for (j = 0; j < keys.length; j++) st[keys[j]] = fakeFor(keys[j], kindOf(src[names[i]][keys[j]]), epochMs);
      } else {
        keys = src[names[i]].slice().sort();
        for (j = 0; j < keys.length; j++) st[keys[j]] = fakeFor(keys[j], undefined, epochMs);
      }
      stores[names[i]] = st;
    }
    return { schema: "state-seed/1", source: fromSnap ? "snapshot-keys" : "empty-reads", stores: stores };
  }

  return { generate: generate };
})();
