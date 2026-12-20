// Run-length codec for the coverage bitmap (crawler build plan T08; spec-ui-crawler §5.4).
//
// Shared by Node (via load.ts / src/crawl/coverage/rle.ts) and the Hermes VM prelude (T20 dumps the
// `__hbcCov` bitmap as one `crawl.cov` record), so it stays in the ES5 subset.
//
// Format (the `covered` string of coverage/1): run lengths in decimal, joined by ",", alternating
// 0-runs and 1-runs and always starting with a 0-run. Only the first run may be 0 (when bit 0 is set);
// the empty bitmap is "". So [0,0,0] -> "3", [1,1] -> "0,2", [1,0] -> "0,1,1". Every bitmap has
// exactly one encoding; decode rejects anything else.
var __hbcCrawlRle = (function () {
  function encode(bits) {
    var out = [];
    var cur = 0;
    var run = 0;
    var i;
    for (i = 0; i < bits.length; i++) {
      var b = bits[i] ? 1 : 0;
      if (b === cur) {
        run++;
      } else {
        out.push(run);
        cur = b;
        run = 1;
      }
    }
    if (bits.length > 0) out.push(run);
    return out.join(",");
  }

  // Run lengths of a canonical string, or an error message string.
  function runs(s) {
    if (typeof s !== "string") return "rle: not a string";
    if (s === "") return [];
    var parts = s.split(",");
    var out = [];
    var i;
    for (i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!/^(0|[1-9][0-9]*)$/.test(p)) return "rle: bad run " + JSON.stringify(p) + " at " + i;
      var n = parseInt(p, 10);
      if (n === 0 && (i > 0 || parts.length === 1)) return "rle: zero-length run at " + i;
      out.push(n);
    }
    return out;
  }

  function decode(s) {
    var r = runs(s);
    if (typeof r === "string") throw new Error(r);
    var bits = [];
    var i;
    var j;
    for (i = 0; i < r.length; i++) for (j = 0; j < r[i]; j++) bits.push(i & 1);
    return bits;
  }

  function sum(s, odd) {
    var r = runs(s);
    if (typeof r === "string") throw new Error(r);
    var n = 0;
    var i;
    for (i = 0; i < r.length; i++) if (!odd || (i & 1) === 1) n += r[i];
    return n;
  }

  // null when s is a canonical encoding of `length` bits (length null: any length), else a message.
  function error(s, length) {
    var r = runs(s);
    if (typeof r === "string") return r;
    var n = 0;
    var i;
    for (i = 0; i < r.length; i++) n += r[i];
    if (length !== null && length !== undefined && n !== length) return "rle: length " + n + " != " + length;
    return null;
  }

  return {
    encode: encode,
    decode: decode,
    length: function (s) { return sum(s, false); },
    count: function (s) { return sum(s, true); },
    error: error,
  };
})();
