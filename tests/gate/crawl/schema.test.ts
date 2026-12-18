// T03 (crawler build plan): crawl artifact schemas + the `str#<sha8>:<len>` text redaction rule.
// Spec: docs-in-progress spec-ui-crawler §5.5 (ui-crawl/1), §6.2 (equiv-crawl/1, redaction),
// §7.2-§7.5 (state-snapshot/1, state-seed/1, mock-templates/1), §5.4 (coverage/1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  SCHEMA_IDS, validate, writeArtifact, readArtifact,
  validateUiCrawl, validateEquivCrawl, validateMockTemplates,
  validateStateSeed, validateStateSnapshot, validateCoverage,
  type SchemaId,
} from "../../../src/crawl/schema.ts";
import { redactString, redactText, REDACT_MIN_LEN } from "../../../src/crawl/redact-text.ts";

const H = (s: string): string => createHash("sha256").update(s).digest("hex");
const sel = { path: [["RCTView", 0], ["RCTView", 1]] as [string, number][], role: "button" };

const SAMPLES: Record<SchemaId, Record<string, unknown>> = {
  "ui-crawl/1": {
    schema: "ui-crawl/1",
    original: { sha256: H("o"), sourceKind: "decompiled", arch: "fabric", bridgeless: true, eventPath: "fabric" },
    host: { planSha256: H("p"), preludeSha256: H("q"), seed: 7, epochMs: 1767225600000, settleMs: 2000 },
    network: { mode: "mock-all", responsesSha256: null, templatesSha256: H("t"), scriptSha256: null },
    state: { snapshotSha256: null, seedSha256: H("s") },
    bounds: { maxDepth: 12, maxEvents: 2000, maxEpisodes: 300, timeMs: 1200000 },
    stop: "exhausted", complete: true,
    states: [{ hash: H("a"), contentHash: H("b"), candidates: 5 }],
    sequences: [{
      id: "s3",
      actions: [
        { kind: "tap", sel },
        { kind: "type", sel: { path: [["RCTView", 0], ["AndroidTextInput", 0]] }, text: "hbc2js test", textSource: "fixed" },
        { kind: "long-press", sel: { path: [["RCTView", 0]], testID: "x", kind: "long-press" } },
        { kind: "toggle", sel },
        { kind: "scroll-to-end", sel },
        { kind: "back" },
      ],
      stateHashes: [H("1"), H("2")], newFunctions: 41,
    }],
    textHook: null,
  },
  "equiv-crawl/1": {
    schema: "equiv-crawl/1", verdict: "DIVERGENT", crawlSha256: H("c"),
    original: { sha256: H("o") }, rebuilt: { sha256: H("r") },
    sequences: [
      { id: "s0", verdict: "EQUIVALENT", reason: null, flags: [], divergence: null,
        soft: [{ segment: 1, kind: "log-text", a: "str#0011aabb:12", b: "str#0011aabc:12" }] },
      { id: "s1", verdict: "DIVERGENT", reason: null, flags: ["stub-gap-suspect"],
        divergence: { segment: 1, actionIndex: 0, actionKind: "tap", sel, stream: "ui", kind: "ui-op",
          a: { op: "createView", tag: 4 }, b: { op: "createView", tag: 5 },
          context: { a: [{ op: "setChildren" }], b: [] } },
        soft: [] },
      { id: "s2", verdict: "INCONCLUSIVE", reason: "boot-throw", flags: [], divergence: null, soft: [] },
    ],
  },
  "mock-templates/1": {
    schema: "mock-templates/1",
    templates: [
      { method: "GET", url: "/api/items/:id", status: 200, headers: { "content-type": "application/json" }, body: { id: 1 } },
      { method: "POST", url: "re:^/api/v[0-9]+/session$", status: 201, bodyFile: "session.json" },
      { method: "DELETE", url: "/api/items/:id", status: 204 },
    ],
  },
  "state-seed/1": {
    schema: "state-seed/1", source: "empty-reads",
    stores: { asyncStorage: { token: "eyJ.fake.jwt", theme: null }, "mmkv:default": { session: "x" } },
  },
  "state-snapshot/1": {
    schema: "state-snapshot/1", source: "export-hook", capturedAtMs: 1767225600000,
    stores: { asyncStorage: { a: "1", n: 2, b: true, z: null }, keychain: { svc: { unavailable: true } } },
  },
  "coverage/1": {
    schema: "coverage/1", original: { sha256: H("o") }, functionCount: 2, hbcFunctionCount: null,
    map: [
      { id: 0, start: 10, end: 40, name: "f", metroModuleId: 3, hbcFunctionId: null },
      { id: 1, start: 50, end: 90, name: null, metroModuleId: null, hbcFunctionId: 7 },
    ],
    covered: "1:1,1:0",
  },
};

const VALIDATORS: Record<SchemaId, (v: unknown) => string[]> = {
  "ui-crawl/1": validateUiCrawl, "equiv-crawl/1": validateEquivCrawl, "mock-templates/1": validateMockTemplates,
  "state-seed/1": validateStateSeed, "state-snapshot/1": validateStateSnapshot, "coverage/1": validateCoverage,
};

// One nested object per schema that must also reject unknown keys.
const NESTED: Record<SchemaId, (v: any) => Record<string, unknown>> = {
  "ui-crawl/1": (v) => v.sequences[0].actions[0].sel,
  "equiv-crawl/1": (v) => v.sequences[1].divergence,
  "mock-templates/1": (v) => v.templates[0],
  "state-seed/1": (v) => v,
  "state-snapshot/1": (v) => v.stores.keychain.svc,
  "coverage/1": (v) => v.map[1],
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("schema: the six crawl schema ids are exported", () => {
  assert.deepEqual([...SCHEMA_IDS].sort(), Object.keys(SAMPLES).sort());
});

for (const id of Object.keys(SAMPLES) as SchemaId[]) {
  test(`schema ${id}: sample validates and round-trips through write/read`, () => {
    const v = SAMPLES[id];
    assert.deepEqual(VALIDATORS[id](v), []);
    assert.deepEqual(validate(id, v), []);
    const text = writeArtifact(id, v);
    assert.ok(text.endsWith("\n"));
    assert.deepEqual(readArtifact(id, text), v);
    assert.equal(writeArtifact(id, readArtifact(id, text)), text);
  });

  test(`schema ${id}: rejects unknown keys (top level and nested) and a wrong schema tag`, () => {
    const top = clone(SAMPLES[id]) as Record<string, unknown>;
    top["extra"] = 1;
    assert.ok(validate(id, top).some((e) => e.includes("extra")), "top-level unknown key");
    const nested = clone(SAMPLES[id]);
    NESTED[id](nested)["bogusKey"] = "x";
    assert.ok(validate(id, nested).some((e) => e.includes("bogusKey")), "nested unknown key");
    const wrong = clone(SAMPLES[id]) as Record<string, unknown>;
    wrong["schema"] = "ui-crawl/2";
    assert.notDeepEqual(validate(id, wrong), []);
    assert.throws(() => writeArtifact(id, top), /extra/);
    assert.throws(() => readArtifact(id, JSON.stringify(nested)), /bogusKey/);
  });
}

test("schema: type checks inside ui-crawl/1 (enum, sha, selector path, action fields)", () => {
  const bad = (f: (v: any) => void): string[] => { const v = clone(SAMPLES["ui-crawl/1"]); f(v); return validateUiCrawl(v); };
  assert.notDeepEqual(bad((v) => { v.original.arch = "skia"; }), []);
  assert.notDeepEqual(bad((v) => { v.host.planSha256 = "..."; }), []);
  assert.notDeepEqual(bad((v) => { v.sequences[0].actions[0].sel.path = [["RCTView", -1]]; }), []);
  assert.notDeepEqual(bad((v) => { v.sequences[0].actions[0].kind = "swipe"; }), []);
  assert.notDeepEqual(bad((v) => { delete v.sequences[0].actions[1].text; }), []);
  assert.notDeepEqual(bad((v) => { v.sequences[0].actions[5].sel = v.sequences[0].actions[0].sel; }), []);
  assert.notDeepEqual(bad((v) => { delete v.bounds; }), []);
  assert.deepEqual(bad((v) => { v.textHook = { command: "my-hook" }; }), []);
});

test("schema: mock-templates/1 rejects body together with bodyFile, a bad regex, and an unknown method", () => {
  const t = (tpl: Record<string, unknown>): string[] => validateMockTemplates({ schema: "mock-templates/1", templates: [tpl] });
  assert.notDeepEqual(t({ method: "GET", url: "/a", status: 200, body: {}, bodyFile: "x.json" }), []);
  assert.notDeepEqual(t({ method: "GET", url: "re:(", status: 200 }), []);
  assert.notDeepEqual(t({ method: "FETCH", url: "/a", status: 200 }), []);
  assert.notDeepEqual(t({ method: "GET", url: "api/a", status: 200 }), []);
});

test("redact-text: str#<sha8>:<len> for strings longer than 3, short strings kept", () => {
  assert.equal(REDACT_MIN_LEN, 4);
  const s = "hbc2js tesT";
  assert.equal(redactString(s), `str#${H(s).slice(0, 8)}:11`);
  assert.equal(redactString("abc"), "abc");
  assert.equal(redactString(""), "");
  assert.match(redactString("abcd"), /^str#[0-9a-f]{8}:4$/);
  // length is UTF-16 code units (JS .length), hash over UTF-8 bytes
  assert.equal(redactString("héllo😀"), `str#${H("héllo😀").slice(0, 8)}:7`);
});

test("redact-text: no literal text survives a deep redaction; keys, numbers, booleans and null kept", () => {
  const secrets = ["Welcome back, Alice", "alice@example.invalid", "Inbox", "Send message", "ééé€x", "deep string"];
  const value = {
    title: secrets[0], user: { email: secrets[1], tabs: [secrets[2], { label: secrets[3] }], n: 42, ok: true, z: null },
    list: [[[secrets[4]]], { a: { b: { c: secrets[5] } } }], short: "ok", tiny: "abc",
  };
  const out = redactText(value);
  const text = JSON.stringify(out);
  for (const s of secrets) assert.ok(!text.includes(s), `literal survived: ${s}`);
  assert.equal(out.tiny, "abc");
  assert.equal(out.user.n, 42);
  assert.equal(out.user.ok, true);
  assert.equal(out.user.z, null);
  assert.deepEqual(Object.keys(out.user), ["email", "tabs", "n", "ok", "z"]);
  assert.deepEqual(redactText(value), out, "deterministic");
  assert.equal(value.title, secrets[0], "input not mutated");
});
