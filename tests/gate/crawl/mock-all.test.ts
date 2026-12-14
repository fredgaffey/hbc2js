// T11/T12 (crawler build plan): pure MOCK-ALL synthesis, auth synthesis, state-seed generator.
// The shared/*.js files run inside the Hermes VM prelude, so they must stay in the ES5 subset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { validateMockTemplates, validateStateSeed } from "../../../src/crawl/schema.ts";

const FILES = ["auth-synth.js", "mock-all.js", "state-seed.js"];
const src = (f: string): string => readFileSync(new URL(`../../../src/crawl/shared/${f}`, import.meta.url), "utf8");
const ctx = vm.createContext({});
vm.runInContext(FILES.map(src).join("\n") + "\nthis.M=__hbcCrawlMockAll;this.A=__hbcCrawlAuthSynth;this.S=__hbcCrawlStateSeed;", ctx);
const J = (x: unknown): any => JSON.parse(JSON.stringify(x)); // detach from the vm realm
const M = (ctx as any).M, A = (ctx as any).A, S = (ctx as any).S;
const synth = (req: any, templates?: any, opts?: any): any => J(M.synthesize(req, templates, opts));
const get = (url: string, headers: any = {}) => ({ method: "GET", url, headers, body: null });
const EPOCH = 1767225600000;

test("shared files stay in the ES5 subset", () => {
  const banned: [string, RegExp][] = [
    ["arrow", /=>/], ["let/const", /(^|[^.\w$])(let|const)\s/], ["template literal", /`/], ["class", /(^|[^.\w$])class\s/],
    ["Map/Set/Promise/Symbol", /\bnew\s+(Map|Set|WeakMap|WeakSet|Promise)\b|\bSymbol\b/], ["spread", /\.\.\./],
    ["ES6 builtins", /\b(Object\.(assign|entries|values)|Array\.from|\.includes\(|\.startsWith\(|\.endsWith\(|\.repeat\()/],
    ["for-of", /\bfor\s*\([^)]*\bof\b/], ["async/await", /\b(async|await)\b/], ["Buffer/btoa/URL", /\b(Buffer|btoa|atob|URL|TextEncoder)\b/],
  ];
  for (const f of FILES) {
    const code = src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.match(code, /^\s*var __hbcCrawl\w+ = \(function\s*\(\)\s*\{/, `${f}: wrapper`);
    for (const [name, re] of banned) assert.doesNotMatch(code, re, `${f}: ${name}`);
  }
});

test("same request gives the same bytes", () => {
  const r = { method: "POST", url: "https://h.invalid/api/things?b=2&a=1", headers: { "Content-Type": "application/json" }, body: '{"x":1}' };
  assert.deepEqual(synth(r), synth(r));
});

test("rule 3: plural GET path gives [], singular gives {}", () => {
  const a = synth(get("https://h.invalid/api/items"));
  assert.equal(a.status, 200); assert.equal(a.body, "[]"); assert.equal(a.label, "default");
  assert.equal(a.headers["content-type"], "application/json");
  assert.equal(synth(get("/api/items/42")).body, "{}");
  assert.equal(synth(get("/api/items/123e4567-e89b-12d3-a456-426614174000?x=1")).body, "{}");
  assert.equal(synth(get("/api/status")).body, "[]"); // ends in s: crude heuristic by design
  assert.equal(synth(get("/api/config")).body, "{}");
});

test("rule 3: JSON vs text/plain decision", () => {
  const t = synth(get("https://h.invalid/page"));
  assert.equal(t.body, ""); assert.equal(t.headers["content-type"], "text/plain"); assert.equal(t.status, 200);
  assert.equal(synth(get("/x/data.json")).headers["content-type"], "application/json");
  assert.equal(synth(get("/page", { Accept: "application/json" })).headers["content-type"], "application/json");
  assert.equal(synth(get("/graphql")).headers["content-type"], "application/json");
});

test("rule 3: POST echoes JSON, else {}; DELETE is 204", () => {
  const p = (body: string | null) => synth({ method: "POST", url: "/api/orders", headers: {}, body });
  assert.equal(p('{"a":[1]}').body, '{"a":[1]}');
  assert.equal(p("not json").body, "{}");
  assert.equal(p(null).body, "{}");
  const d = synth({ method: "DELETE", url: "/api/orders/7", headers: {}, body: null });
  assert.equal(d.status, 204); assert.equal(d.body, "");
});

test("GraphQL gives {data:{}}", () => {
  const g = synth({ method: "POST", url: "/graphql", headers: {}, body: JSON.stringify({ query: "query Feed { feed { id } }" }) });
  assert.equal(g.body, '{"data":{}}'); assert.equal(g.label, "default");
});

test("rule 1: template wins, gives 2 items, validates against mock-templates/1", () => {
  const templates = { schema: "mock-templates/1", templates: [
    { method: "GET", url: "/api/items", status: 200, body: [{ id: 1 }, { id: 2 }] },
    { method: "GET", url: "/api/items/:id", status: 404, headers: { "x-a": "b" }, body: { error: "no" } },
    { method: "GET", url: "re:^/re/\\d+$", status: 202, body: "raw" },
  ] };
  assert.deepEqual(validateMockTemplates(templates), []);
  const a = synth(get("https://h.invalid/api/items?page=1"), templates);
  assert.equal(a.label, "template"); assert.equal(J(JSON.parse(a.body)).length, 2);
  const b = synth(get("/api/items/9"), templates);
  assert.equal(b.status, 404); assert.equal(b.headers["x-a"], "b"); assert.equal(b.body, '{"error":"no"}');
  assert.equal(synth(get("/re/12"), templates).status, 202);
  assert.equal(synth(get("/re/12"), templates).body, "raw");
  assert.equal(synth({ method: "POST", url: "/api/items", headers: {}, body: null }, templates).label, "default");
  assert.equal(synth(get("/api/items"), templates, { readFile: () => "" }).label, "template");
});

test("bodyFile uses opts.readFile, else empty", () => {
  const t = { schema: "mock-templates/1", templates: [{ method: "GET", url: "/f", status: 200, bodyFile: "f.json" }] };
  assert.equal(synth(get("/f"), t, { readFile: (n: string) => "FILE:" + n }).body, "FILE:f.json");
  assert.equal(synth(get("/f"), t).body, "");
});

test("auth: sign-in paths and GraphQL ops give net.synth auth", () => {
  for (const u of ["/api/login", "/v1/Sign-In", "/api/sessions", "/auth/refresh", "/oauth/token", "/users/otp/send", "/verify", "/authenticate"]) {
    const r = synth({ method: "POST", url: "https://h.invalid" + u, headers: {}, body: "{}" }, undefined, { epochMs: EPOCH });
    assert.equal(r.label, "auth", u); assert.equal(r.status, 200);
  }
  const g = synth({ method: "POST", url: "/graphql", headers: {}, body: JSON.stringify({ operationName: "SignInUser", query: "mutation SignInUser { x }" }) });
  assert.equal(g.label, "auth");
  const g2 = synth({ method: "POST", url: "/graphql", headers: {}, body: JSON.stringify({ query: "mutation login_user { x }" }) });
  assert.equal(g2.label, "auth");
  assert.equal(synth({ method: "POST", url: "/graphql", headers: {}, body: JSON.stringify({ query: "query Footprint { x }" }) }).label, "default");
  assert.equal(synth({ method: "POST", url: "/api/authors", headers: {}, body: "{}" }).label, "default");
  assert.equal(synth({ method: "DELETE", url: "/api/session", headers: {}, body: null }).label, "default");
});

test("auth: union body and unsigned JWT with exp = epoch + 1 year", () => {
  const r = synth({ method: "POST", url: "/api/login", headers: {}, body: "{}" }, undefined, { epochMs: EPOCH });
  const b = JSON.parse(r.body);
  for (const k of ["token", "accessToken", "access_token", "refreshToken", "refresh_token", "idToken"]) assert.equal(typeof b[k], "string", k);
  assert.equal(b.token_type, "Bearer"); assert.equal(b.expires_in, 31536000);
  assert.deepEqual(b.user, { id: "hbc2js-user-1", email: "crawler@example.invalid", name: "hbc2js" });
  const [h, p, sig] = b.token.split(".");
  assert.equal(sig, "");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "none", typ: "JWT" });
  const pl = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.equal(pl.sub, "hbc2js-user-1"); assert.equal(pl.exp, EPOCH / 1000 + 31536000);
  assert.equal(A.jwt(EPOCH), b.token);
});

test("template beats auth synthesis (rule 1 first)", () => {
  const t = { schema: "mock-templates/1", templates: [{ method: "POST", url: "/api/login", status: 401, body: {} }] };
  assert.equal(synth({ method: "POST", url: "/api/login", headers: {}, body: "{}" }, t).status, 401);
});

// ---- T12 state-seed ----
const seed = (i: any): any => J(S.generate(i));

test("seed: empty-read key-name rules", () => {
  const s = seed({ epochMs: EPOCH, emptyReads: { asyncStorage: ["authToken", "jwt", "sessionId", "credentials", "userProfile", "account", "me", "theme", "username_hint", "name"] } });
  assert.deepEqual(validateStateSeed(s), []);
  assert.equal(s.source, "empty-reads");
  const st = s.stores.asyncStorage;
  for (const k of ["authToken", "jwt", "sessionId", "credentials"]) assert.equal(st[k], A.jwt(EPOCH), k);
  for (const k of ["userProfile", "account", "me"]) assert.deepEqual(JSON.parse(st[k]), { id: "hbc2js-user-1", email: "crawler@example.invalid", name: "hbc2js" }, k);
  for (const k of ["theme", "name"]) assert.equal(st[k], null, k);
  assert.equal(st.username_hint === null, false); // contains "user"
});

test("seed: snapshot key set keeps kinds, canary value absent", () => {
  const CANARY = "CANARY-real-secret-9f3a";
  const snap = { schema: "state-snapshot/1", source: "raw", capturedAtMs: 1, stores: {
    keychain: { accessToken: CANARY, flag: true, count: 7, other: CANARY, gone: null, locked: { unavailable: true } } } };
  const s = seed({ epochMs: EPOCH, snapshot: snap });
  assert.deepEqual(validateStateSeed(s), []);
  assert.equal(s.source, "snapshot-keys");
  assert.equal(JSON.stringify(s).includes(CANARY), false);
  const k = s.stores.keychain;
  assert.equal(k.accessToken, A.jwt(EPOCH));
  assert.equal(k.flag, "false"); assert.equal(k.count, "0"); assert.equal(typeof k.other, "string");
  assert.equal(k.gone, null); assert.equal(k.locked, null);
  assert.deepEqual(Object.keys(k), Object.keys(k).slice().sort());
});

test("seed: deterministic and sorted", () => {
  const i = { epochMs: EPOCH, emptyReads: { b: ["z", "token"], a: ["y"] } };
  assert.equal(JSON.stringify(seed(i)), JSON.stringify(seed(i)));
  assert.deepEqual(Object.keys(seed(i).stores), ["a", "b"]);
});
