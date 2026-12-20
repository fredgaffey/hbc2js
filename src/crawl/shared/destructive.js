// T29 (spec-ui-crawler §8.3): pure destructive-control classifier. Pure ES5, no I/O.
// Usage: var C = __hbcCrawlDestructive.create(safetyTermsJson); C.classify(node, {mode: "offline"|"scripted-real"}).
// A match is reported by term and field, NEVER by label text.
var __hbcCrawlDestructive = (function () {
  // Checked fields; "id" fields get camelCase splitting (testID, nativeID, resource-id).
  var FIELDS = [
    ["accessibilityLabel", false], ["ariaLabel", false], ["testID", true], ["nativeID", true],
    ["accessibilityHint", false], ["title", false], ["text", false],
    ["contentDesc", false], ["resourceId", true]
  ];
  var MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;
  // Not a letter or digit: ASCII punctuation/controls, Latin-1 symbols, general punctuation and symbol blocks,
  // CJK punctuation, variation selectors, surrogates (emoji), specials. Everything else counts as a letter.
  var NONWORD = /[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\xbf\xd7\xf7\u2000-\u2bff\u3000-\u303f\ufe00-\ufe0f\ufe30-\ufe6f\ud800-\udfff\ufff0-\uffff]/g;

  function fullwidth(s) { // fallback when String.prototype.normalize is missing
    return s.replace(/[\uff01-\uff5e]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xfee0); }).replace(/\u3000/g, " ");
  }

  // Unicode NFKC, then NFD without combining marks, camelCase split (ids only), non-letters to space, lower-case.
  function fold(value, isId, noNative) {
    var s = String(value);
    if (!noNative && typeof s.normalize === "function") s = s.normalize("NFKC").normalize("NFD");
    else s = fullwidth(s);
    s = s.replace(MARKS, "");
    if (isId) s = s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
    return s.replace(NONWORD, " ").toLowerCase();
  }

  function words(value, isId, noNative) {
    var parts = fold(value, isId, noNative).split(" "), out = [], i;
    for (i = 0; i < parts.length; i++) { if (parts[i] !== "") out.push(parts[i]); }
    return out;
  }

  function prefixAt(toks, at, w) { // every term word is a PREFIX of the consecutive token
    var j;
    if (at + w.length > toks.length) return false;
    for (j = 0; j < w.length; j++) { if (toks[at + j].indexOf(w[j]) !== 0) return false; }
    return true;
  }

  function exactAt(toks, at, w) {
    var j;
    if (at + w.length > toks.length) return false;
    for (j = 0; j < w.length; j++) { if (toks[at + j] !== w[j]) return false; }
    return true;
  }

  function create(data) {
    var terms = [], exempt = [], seen = {}, lang, list, i;
    if (!data || data.schema !== "safety-terms/1") throw new Error("safety-terms: bad schema");
    for (lang in data.terms) {
      if (!Object.prototype.hasOwnProperty.call(data.terms, lang)) continue;
      list = data.terms[lang];
      for (i = 0; i < list.length; i++) {
        if (seen[list[i]] === true) continue; // same spelling in two languages: one term
        seen[list[i]] = true;
        terms.push({ term: list[i], words: words(list[i], false) });
      }
    }
    for (i = 0; i < data.exempt.length; i++) exempt.push(data.exempt[i]);

    function exemptAt(toks, at) {
      var k;
      for (k = 0; k < exempt.length; k++) { if (exactAt(toks, at, exempt[k])) return true; }
      return false;
    }

    function matchTokens(toks) { // returns matching terms (spec spelling), no label text
      var hits = [], t, at;
      for (t = 0; t < terms.length; t++) {
        for (at = 0; at < toks.length; at++) {
          if (prefixAt(toks, at, terms[t].words) && !exemptAt(toks, at)) { hits.push(terms[t].term); break; }
        }
      }
      return hits;
    }

    // node: {accessibilityLabel, ariaLabel, testID, nativeID, accessibilityHint, title, text | texts[], contentDesc, resourceId}
    // -> {verdict: "safe"|"destructive"|"refused", reason: null|"unlabelled-control", labelled, hits: [{term, field}]}
    function classify(node, opts) {
      var scripted = !!opts && opts.mode === "scripted-real", hits = [], labelled = false, f, v, toks, m, k;
      for (f = 0; f < FIELDS.length; f++) {
        v = node[FIELDS[f][0]];
        if (FIELDS[f][0] === "text" && Object.prototype.toString.call(node.texts) === "[object Array]") {
          v = (typeof v === "string" ? v + " " : "") + node.texts.join(" ");
        }
        if (typeof v !== "string") continue;
        toks = words(v, FIELDS[f][1]);
        if (toks.length > 0) labelled = true;
        m = matchTokens(toks);
        for (k = 0; k < m.length; k++) hits.push({ term: m[k], field: FIELDS[f][0] });
      }
      if (hits.length > 0) return { verdict: "destructive", reason: null, labelled: labelled, hits: hits };
      if (!labelled) {
        if (scripted) return { verdict: "refused", reason: "unlabelled-control", labelled: false, hits: hits };
        return { verdict: "destructive", reason: "unlabelled-control", labelled: false, hits: hits };
      }
      return { verdict: "safe", reason: null, labelled: true, hits: hits };
    }

    return { classify: classify, termCount: terms.length };
  }

  return { create: create, words: words };
})();
