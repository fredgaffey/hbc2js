// T11 (spec-ui-crawler §7.3 MOCK-ALL rules 1 and 3, §7.5 auth): response = pure function of the request.
// Pure ES5 (runs in the Hermes VM prelude). Needs __hbcCrawlAuthSynth defined earlier in the same scope.
var __hbcCrawlMockAll = (function () {
  var JSON_CT = "application/json";

  function header(headers, name) {
    var k, want = name.toLowerCase();
    for (k in headers) { if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === want) return String(headers[k]); }
    return "";
  }

  function tryParse(s) {
    if (typeof s !== "string" || s === "") return null;
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  function segments(path) {
    var raw = path.split("/"), out = [], i, s;
    for (i = 0; i < raw.length; i++) {
      s = raw[i];
      if (s === "") continue;
      if (/^\d+$/.test(s) || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s) || /^[0-9a-fA-F]{24,}$/.test(s)) s = ":id";
      out.push(s);
    }
    return out;
  }

  function matchTemplate(t, method, path) {
    if (String(t.method).toUpperCase() !== method) return false;
    var u = String(t.url), a, b, i;
    if (u.slice(0, 3) === "re:") { try { return new RegExp(u.slice(3)).test(path); } catch (e) { return false; } }
    a = u.split("/").filter(function (x) { return x !== ""; });
    b = path.split("/").filter(function (x) { return x !== ""; });
    if (a.length !== b.length) return false;
    for (i = 0; i < a.length; i++) { if (a[i].charAt(0) !== ":" && a[i] !== b[i]) return false; }
    return true;
  }

  function result(status, ct, body, label, extra) {
    var h = { "content-type": ct }, k;
    if (extra) { for (k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) h[k.toLowerCase()] = extra[k]; } }
    return { status: status, headers: h, body: body, label: label };
  }

  function fromTemplate(t, opts) {
    var body = "", ct = "text/plain";
    if (t.bodyFile !== undefined) {
      body = opts && typeof opts.readFile === "function" ? String(opts.readFile(t.bodyFile)) : "";
      ct = JSON_CT;
    } else if (t.body !== undefined) {
      if (typeof t.body === "string") body = t.body;
      else { body = JSON.stringify(t.body); ct = JSON_CT; }
    }
    return result(t.status, ct, body, "template", t.headers);
  }

  // req {method,url,headers,body}; templates = mock-templates/1 object or null; opts {epochMs, readFile}
  function synthesize(req, templates, opts) {
    var A = __hbcCrawlAuthSynth;
    var method = String(req.method || "GET").toUpperCase();
    var headers = req.headers || {};
    var path = A.pathOf(req.url);
    var epochMs = opts && typeof opts.epochMs === "number" ? opts.epochMs : A.DEFAULT_EPOCH_MS;
    var parsed = tryParse(req.body), i, list;

    // Rule 1: per-endpoint template, first match wins.
    list = templates && templates.templates ? templates.templates : [];
    for (i = 0; i < list.length; i++) { if (matchTemplate(list[i], method, path)) return fromTemplate(list[i], opts); }

    // Sign-in synthesis (spec 7.5): instead of the rule 3 default.
    if (A.isSignIn(req, parsed)) return result(200, JSON_CT, JSON.stringify(A.body(epochMs)), "auth");

    // Rule 3: empty-but-valid default.
    var segs = segments(path), last = segs.length ? segs[segs.length - 1] : "";
    var isGraphql = parsed !== null && typeof parsed === "object" && typeof parsed.query === "string";
    var wantsJson = isGraphql || /json/i.test(header(headers, "accept")) || /json/i.test(header(headers, "content-type")) ||
      /\.json$/i.test(path) || segs[0] === "api" || segs[0] === "graphql";
    if (method === "DELETE") return result(204, wantsJson ? JSON_CT : "text/plain", "", "default");
    if (!wantsJson) return result(200, "text/plain", "", "default");
    if (isGraphql) return result(200, JSON_CT, '{"data":{}}', "default");
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      return result(200, JSON_CT, parsed !== null && typeof parsed === "object" ? JSON.stringify(parsed) : "{}", "default");
    }
    if (last === ":id") return result(200, JSON_CT, "{}", "default");
    if (/^[A-Za-z][A-Za-z0-9_-]*s$/.test(last)) return result(200, JSON_CT, "[]", "default");
    return result(200, JSON_CT, "{}", "default");
  }

  return { synthesize: synthesize };
})();
