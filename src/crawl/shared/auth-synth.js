// T11 (spec-ui-crawler §7.5 mechanism 1): synthesised sign-in success. Pure ES5 (runs in the Hermes VM prelude).
var __hbcCrawlAuthSynth = (function () {
  var YEAR_S = 31536000;
  var DEFAULT_EPOCH_MS = 1767225600000;
  var WORDS = { "login": 1, "login-": 0, "signin": 1, "session": 1, "sessions": 1, "auth": 1, "token": 1,
    "authenticate": 1, "verify": 1, "otp": 1 };
  var SEG = /^(log-?in|sign-?in|sessions?|auth|token|authenticate|verify|otp)$/i;
  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

  function b64url(s) { // ASCII only
    var out = "", i, a, b, c, n;
    for (i = 0; i < s.length; i += 3) {
      a = s.charCodeAt(i); b = i + 1 < s.length ? s.charCodeAt(i + 1) : NaN; c = i + 2 < s.length ? s.charCodeAt(i + 2) : NaN;
      n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63);
      if (b === b) out += B64.charAt((n >> 6) & 63);
      if (c === c) out += B64.charAt(n & 63);
    }
    return out;
  }

  function jwt(epochMs) {
    var ms = typeof epochMs === "number" ? epochMs : DEFAULT_EPOCH_MS;
    var iat = Math.floor(ms / 1000);
    var head = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
    var pay = b64url(JSON.stringify({ sub: "hbc2js-user-1", iat: iat, exp: iat + YEAR_S }));
    return head + "." + pay + ".";
  }

  function user() { return { id: "hbc2js-user-1", email: "crawler@example.invalid", name: "hbc2js" }; }

  function body(epochMs) {
    var t = jwt(epochMs);
    return { token: t, accessToken: t, access_token: t, refreshToken: t, refresh_token: t, idToken: t,
      token_type: "Bearer", expires_in: YEAR_S, user: user() };
  }

  function pathOf(url) {
    var p = String(url).replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\/?#]*/, "");
    var q = p.search(/[?#]/);
    if (q >= 0) p = p.slice(0, q);
    return p === "" ? "/" : p;
  }

  function pathMatches(url) {
    var segs = pathOf(url).split("/"), i;
    for (i = 0; i < segs.length; i++) { if (segs[i] && SEG.test(segs[i])) return true; }
    return false;
  }

  // GraphQL operation name: explicit operationName, else the name after query/mutation.
  function opName(parsed) {
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.operationName === "string" && parsed.operationName) return parsed.operationName;
    if (typeof parsed.query === "string") {
      var m = /(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(parsed.query);
      if (m) return m[1];
    }
    return null;
  }

  function nameMatches(name) {
    var words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-]+/g, " ").toLowerCase().split(/\s+/), i, j;
    var single = { login: 1, signin: 1, session: 1, sessions: 1, auth: 1, token: 1, authenticate: 1, verify: 1, otp: 1 };
    for (i = 0; i < words.length; i++) {
      if (single[words[i]] === 1) return true;
      if (i + 1 < words.length) { j = words[i] + words[i + 1]; if (j === "login" || j === "signin") return true; }
    }
    return false;
  }

  // req {method,url,body}; parsedBody = JSON.parse(req.body) or null (caller may pass it to save a parse)
  function isSignIn(req, parsedBody) {
    var m = String(req.method || "GET").toUpperCase();
    if (m === "DELETE" || m === "HEAD" || m === "OPTIONS") return false;
    if (pathMatches(req.url)) return true;
    var n = opName(parsedBody);
    return n !== null && nameMatches(n);
  }

  return { isSignIn: isSignIn, body: body, jwt: jwt, user: user, pathOf: pathOf, DEFAULT_EPOCH_MS: DEFAULT_EPOCH_MS };
})();
