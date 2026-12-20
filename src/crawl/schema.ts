// Crawl artifact schemas (crawler build plan T03; spec-ui-crawler §5.4, §5.5, §6.2, §7.2-§7.5).
//
// Six JSON artifacts, each tagged with `schema: "<id>"`. Every validator is strict: unknown keys are
// rejected at every level except free-form maps (store contents, template headers / bodies, diff
// records), sha256 fields must be 64 lowercase hex, and enums are closed. `validate*()` returns a
// list of `$.path: message` errors (empty = valid). `writeArtifact` validates and serialises with a
// fixed layout; `readArtifact` parses and validates.
import { rleError } from "./coverage/rle.ts";

export const SCHEMA_IDS = [
  "ui-crawl/1", "equiv-crawl/1", "mock-templates/1", "state-seed/1", "state-snapshot/1", "coverage/1",
] as const;
export type SchemaId = (typeof SCHEMA_IDS)[number];

export type Sha256 = string;
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

// ---- ui-crawl/1 (§5.5) ----
export const ACTION_KINDS = ["tap", "long-press", "type", "toggle", "scroll-to-end", "back"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];
export interface Selector {
  path: [string, number][];
  testID?: string;
  role?: string;
  kind?: ActionKind;
}
export type CrawlAction =
  | { kind: "tap" | "long-press" | "toggle" | "scroll-to-end"; sel: Selector }
  | { kind: "type"; sel: Selector; text: string; textSource: "fixed" | "hook" }
  | { kind: "back" };
export interface UiCrawl {
  schema: "ui-crawl/1";
  original: {
    sha256: Sha256; sourceKind: "bundle-js" | "decompiled"; arch: "paper" | "fabric";
    bridgeless: boolean; eventPath: "bridge" | "callable" | "fabric";
  };
  host: { planSha256: Sha256; preludeSha256: Sha256; seed: number; epochMs: number; settleMs: number };
  network: {
    mode: "mock-all" | "replay" | "pass-through";
    responsesSha256: Sha256 | null; templatesSha256: Sha256 | null; scriptSha256: Sha256 | null;
  };
  state: { snapshotSha256: Sha256 | null; seedSha256: Sha256 | null };
  bounds: { maxDepth: number; maxEvents: number; maxEpisodes: number; timeMs: number };
  stop: string;
  complete: boolean;
  states: { hash: Sha256; contentHash: Sha256; candidates: number }[];
  sequences: { id: string; actions: CrawlAction[]; stateHashes: Sha256[]; newFunctions: number }[];
  textHook: null | { command: string };
}

// ---- equiv-crawl/1 (§6.2) ----
export const VERDICTS = ["EQUIVALENT", "DIVERGENT", "INCONCLUSIVE"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const STREAMS = ["ui", "native", "network", "error", "log", "target"] as const;
export const DIVERGENCE_KINDS = [
  "ui-op", "ui-tree", "native-call", "network-request-extra", "network-request-missing",
  "network-request-differs", "error", "log-level", "target-unresolved", "target-ambiguous",
] as const;
export const INCONCLUSIVE_REASONS = [
  "boot-throw", "nondeterministic-prefix", "instrumentation-leak", "cap-hit", "no-vm",
] as const;
export const SEQUENCE_FLAGS = ["stub-gap-suspect", "nondeterministic-input-source"] as const;
export interface Divergence {
  segment: number;
  actionIndex: number | null;
  actionKind: ActionKind | null;
  sel: Selector | null;
  stream: (typeof STREAMS)[number];
  kind: (typeof DIVERGENCE_KINDS)[number];
  a: Json;
  b: Json;
  context: { a: Json[]; b: Json[] };
}
export interface EquivCrawl {
  schema: "equiv-crawl/1";
  verdict: Verdict;
  crawlSha256: Sha256;
  original: { sha256: Sha256 };
  rebuilt: { sha256: Sha256 };
  sequences: {
    id: string;
    verdict: Verdict;
    reason: (typeof INCONCLUSIVE_REASONS)[number] | null;
    flags: (typeof SEQUENCE_FLAGS)[number][];
    divergence: Divergence | null;
    soft: { segment: number; kind: "log-text"; a: Json; b: Json }[];
  }[];
}

// ---- mock-templates/1 (§7.3 rule 1) ----
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export interface MockTemplate {
  method: (typeof HTTP_METHODS)[number];
  /** Path pattern (`/api/items/:id`) or `re:<regex>` over the URL path. */
  url: string;
  status: number;
  headers?: Record<string, string>;
  body?: Json;
  bodyFile?: string;
}
export interface MockTemplates { schema: "mock-templates/1"; templates: MockTemplate[] }

// ---- state-snapshot/1 (§7.2, §7.4) and state-seed/1 (§7.5) ----
export type StoreValue = string | number | boolean | null | { unavailable: true };
export interface StateSnapshot {
  schema: "state-snapshot/1";
  source: "export-hook" | "raw" | "pass-through";
  capturedAtMs: number | null;
  /** store name (`asyncStorage`, `mmkv:<id>`, `keychain`, ...) -> key -> value */
  stores: Record<string, Record<string, StoreValue>>;
}
export interface StateSeed {
  schema: "state-seed/1";
  source: "empty-reads" | "snapshot-keys";
  /** null = the key stays empty */
  stores: Record<string, Record<string, string | null>>;
}

// ---- coverage/1 (§5.4) ----
export interface CoverageFn {
  id: number; start: number; end: number; name: string | null;
  metroModuleId: number | null; hbcFunctionId: number | null;
}
export interface Coverage {
  schema: "coverage/1";
  original: { sha256: Sha256 };
  functionCount: number;
  hbcFunctionCount: number | null;
  map: CoverageFn[];
  /** run-length encoded covered bitmap, bit N = map[N] ran; canonical, functionCount bits
   *  (format and codec: src/crawl/shared/rle.js, T08) */
  covered: string;
}

export interface SchemaTypes {
  "ui-crawl/1": UiCrawl; "equiv-crawl/1": EquivCrawl; "mock-templates/1": MockTemplates;
  "state-seed/1": StateSeed; "state-snapshot/1": StateSnapshot; "coverage/1": Coverage;
}

// ---------------------------------------------------------------------------------------------
// Checks
type Check = (v: unknown, path: string, errs: string[]) => void;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (errs: string[], path: string, msg: string): void => { errs.push(`${path}: ${msg}`); };

const str: Check = (v, p, e) => { if (typeof v !== "string") fail(e, p, "expected string"); };
const nonEmpty: Check = (v, p, e) => { if (typeof v !== "string" || v === "") fail(e, p, "expected non-empty string"); };
const sha: Check = (v, p, e) => { if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) fail(e, p, "expected sha256 hex"); };
const bool: Check = (v, p, e) => { if (typeof v !== "boolean") fail(e, p, "expected boolean"); };
const num: Check = (v, p, e) => { if (typeof v !== "number" || !Number.isFinite(v)) fail(e, p, "expected finite number"); };
const nat: Check = (v, p, e) => { if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) fail(e, p, "expected integer >= 0"); };
const int: Check = (v, p, e) => { if (typeof v !== "number" || !Number.isSafeInteger(v)) fail(e, p, "expected integer"); };
const lit = (x: string): Check => (v, p, e) => { if (v !== x) fail(e, p, `expected ${JSON.stringify(x)}`); };
const enm = (xs: readonly string[]): Check => (v, p, e) => {
  if (typeof v !== "string" || !xs.includes(v)) fail(e, p, `expected one of ${xs.join("|")}`);
};
const nullable = (c: Check): Check => (v, p, e) => { if (v !== null) c(v, p, e); };
const arr = (c: Check): Check => (v, p, e) => {
  if (!Array.isArray(v)) { fail(e, p, "expected array"); return; }
  v.forEach((x, i) => c(x, `${p}[${i}]`, e));
};
const record = (c: Check): Check => (v, p, e) => {
  if (!isObj(v)) { fail(e, p, "expected object"); return; }
  for (const [k, x] of Object.entries(v)) c(x, `${p}[${JSON.stringify(k)}]`, e);
};
const json: Check = (v, p, e) => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") { if (!Number.isFinite(v)) fail(e, p, "non-finite number"); return; }
  if (Array.isArray(v)) { v.forEach((x, i) => json(x, `${p}[${i}]`, e)); return; }
  if (isObj(v) && Object.getPrototypeOf(v) === Object.prototype) {
    for (const [k, x] of Object.entries(v)) json(x, `${p}.${k}`, e);
    return;
  }
  fail(e, p, "not a JSON value");
};
function obj(req: Record<string, Check>, opt: Record<string, Check> = {}): Check {
  return (v, p, e) => {
    if (!isObj(v)) { fail(e, p, "expected object"); return; }
    for (const k of Object.keys(v)) if (!(k in req) && !(k in opt)) fail(e, p, `unknown key "${k}"`);
    for (const [k, c] of Object.entries(req)) {
      if (!(k in v)) fail(e, p, `missing key "${k}"`);
      else c(v[k], `${p}.${k}`, e);
    }
    for (const [k, c] of Object.entries(opt)) if (k in v) c(v[k], `${p}.${k}`, e);
  };
}
const all = (...cs: Check[]): Check => (v, p, e) => { for (const c of cs) c(v, p, e); };
const when = (pred: (v: Record<string, unknown>) => boolean, msg: string): Check => (v, p, e) => {
  if (isObj(v) && !pred(v)) fail(e, p, msg);
};

// ---- ui-crawl/1 ----
const pathStep: Check = (v, p, e) => {
  if (!Array.isArray(v) || v.length !== 2) { fail(e, p, "expected [viewName, index]"); return; }
  nonEmpty(v[0], `${p}[0]`, e);
  nat(v[1], `${p}[1]`, e);
};
const selector = obj({ path: arr(pathStep) }, { testID: str, role: str, kind: enm(ACTION_KINDS) });
const action: Check = (v, p, e) => {
  if (!isObj(v)) { fail(e, p, "expected object"); return; }
  switch (v["kind"]) {
    case "back": obj({ kind: str })(v, p, e); return;
    case "type": obj({ kind: str, sel: selector, text: str, textSource: enm(["fixed", "hook"]) })(v, p, e); return;
    case "tap": case "long-press": case "toggle": case "scroll-to-end":
      obj({ kind: str, sel: selector })(v, p, e); return;
    default: fail(e, `${p}.kind`, `expected one of ${ACTION_KINDS.join("|")}`);
  }
};
const uiCrawl = obj({
  schema: lit("ui-crawl/1"),
  original: obj({
    sha256: sha, sourceKind: enm(["bundle-js", "decompiled"]), arch: enm(["paper", "fabric"]),
    bridgeless: bool, eventPath: enm(["bridge", "callable", "fabric"]),
  }),
  host: obj({ planSha256: sha, preludeSha256: sha, seed: int, epochMs: num, settleMs: nat }),
  network: obj({
    mode: enm(["mock-all", "replay", "pass-through"]),
    responsesSha256: nullable(sha), templatesSha256: nullable(sha), scriptSha256: nullable(sha),
  }),
  state: obj({ snapshotSha256: nullable(sha), seedSha256: nullable(sha) }),
  bounds: obj({ maxDepth: nat, maxEvents: nat, maxEpisodes: nat, timeMs: nat }),
  stop: (v, p, e) => { if (typeof v !== "string" || !/^[a-z][a-z0-9-]*$/.test(v)) fail(e, p, "expected kebab-case stop reason"); },
  complete: bool,
  states: arr(obj({ hash: sha, contentHash: sha, candidates: nat })),
  sequences: arr(obj({ id: nonEmpty, actions: arr(action), stateHashes: arr(sha), newFunctions: nat })),
  textHook: nullable(obj({ command: nonEmpty })),
});

// ---- equiv-crawl/1 ----
const divergence = obj({
  segment: nat, actionIndex: nullable(nat), actionKind: nullable(enm(ACTION_KINDS)), sel: nullable(selector),
  stream: enm(STREAMS), kind: enm(DIVERGENCE_KINDS), a: json, b: json,
  context: obj({ a: arr(json), b: arr(json) }),
});
const seqResult = all(
  obj({
    id: nonEmpty, verdict: enm(VERDICTS), reason: nullable(enm(INCONCLUSIVE_REASONS)),
    flags: arr(enm(SEQUENCE_FLAGS)), divergence: nullable(divergence),
    soft: arr(obj({ segment: nat, kind: lit("log-text"), a: json, b: json })),
  }),
  when((v) => (v["verdict"] === "DIVERGENT") === (v["divergence"] !== null), "divergence is set iff verdict is DIVERGENT"),
  when((v) => (v["verdict"] === "INCONCLUSIVE") === (v["reason"] !== null), "reason is set iff verdict is INCONCLUSIVE"),
);
export function rollupVerdict(vs: readonly Verdict[]): Verdict {
  if (vs.includes("DIVERGENT")) return "DIVERGENT";
  if (vs.includes("INCONCLUSIVE")) return "INCONCLUSIVE";
  return "EQUIVALENT";
}
const equivCrawl = all(
  obj({
    schema: lit("equiv-crawl/1"), verdict: enm(VERDICTS), crawlSha256: sha,
    original: obj({ sha256: sha }), rebuilt: obj({ sha256: sha }), sequences: arr(seqResult),
  }),
  when((v) => {
    const seqs = v["sequences"];
    if (!Array.isArray(seqs) || seqs.length === 0) return true;
    return rollupVerdict(seqs.map((s) => (isObj(s) ? s["verdict"] : undefined) as Verdict)) === v["verdict"];
  }, "verdict must be the rollup of the sequence verdicts"),
);

// ---- mock-templates/1 ----
const urlPattern: Check = (v, p, e) => {
  if (typeof v !== "string") { fail(e, p, "expected string"); return; }
  if (v.startsWith("re:")) {
    try { new RegExp(v.slice(3)); } catch { fail(e, p, "invalid regex"); }
  } else if (!v.startsWith("/")) fail(e, p, "expected a path pattern starting with / or re:<regex>");
};
const mockTemplates = obj({
  schema: lit("mock-templates/1"),
  templates: arr(all(
    obj(
      { method: enm(HTTP_METHODS), url: urlPattern,
        status: (v, p, e) => { if (typeof v !== "number" || !Number.isInteger(v) || v < 100 || v > 599) fail(e, p, "expected HTTP status 100-599"); } },
      { headers: record(str), body: json, bodyFile: nonEmpty },
    ),
    when((v) => !("body" in v && "bodyFile" in v), "body and bodyFile are exclusive"),
  )),
});

// ---- state ----
const storeValue: Check = (v, p, e) => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") { num(v, p, e); return; }
  obj({ unavailable: (x, q, f) => { if (x !== true) fail(f, q, "expected true"); } })(v, p, e);
};
const stateSnapshot = obj({
  schema: lit("state-snapshot/1"), source: enm(["export-hook", "raw", "pass-through"]),
  capturedAtMs: nullable(num), stores: record(record(storeValue)),
});
const stateSeed = obj({
  schema: lit("state-seed/1"), source: enm(["empty-reads", "snapshot-keys"]),
  stores: record(record(nullable(str))),
});

// ---- coverage/1 ----
const coverage = all(
  obj({
    schema: lit("coverage/1"), original: obj({ sha256: sha }), functionCount: nat,
    hbcFunctionCount: nullable(nat),
    map: arr(all(
      obj({ id: nat, start: nat, end: nat, name: nullable(str), metroModuleId: nullable(nat), hbcFunctionId: nullable(nat) }),
      when((f) => typeof f["start"] !== "number" || typeof f["end"] !== "number" || f["start"] <= f["end"], "start must be <= end"),
    )),
    covered: str,
  }),
  when((v) => !Array.isArray(v["map"]) || v["map"].length === v["functionCount"], "map length must equal functionCount"),
  when((v) => typeof v["covered"] !== "string" || typeof v["functionCount"] !== "number" || rleError(v["covered"], v["functionCount"]) === null,
    "covered must be the canonical RLE of functionCount bits (src/crawl/shared/rle.js)"),
  when((v) => !Array.isArray(v["map"]) || v["map"].every((f, i) => !isObj(f) || f["id"] === i), "map ids must be 0..n-1 in order"),
);

const CHECKS: Record<SchemaId, Check> = {
  "ui-crawl/1": uiCrawl, "equiv-crawl/1": equivCrawl, "mock-templates/1": mockTemplates,
  "state-seed/1": stateSeed, "state-snapshot/1": stateSnapshot, "coverage/1": coverage,
};

export function validate(id: SchemaId, v: unknown): string[] {
  const errs: string[] = [];
  CHECKS[id](v, "$", errs);
  return errs;
}
export const validateUiCrawl = (v: unknown): string[] => validate("ui-crawl/1", v);
export const validateEquivCrawl = (v: unknown): string[] => validate("equiv-crawl/1", v);
export const validateMockTemplates = (v: unknown): string[] => validate("mock-templates/1", v);
export const validateStateSeed = (v: unknown): string[] => validate("state-seed/1", v);
export const validateStateSnapshot = (v: unknown): string[] => validate("state-snapshot/1", v);
export const validateCoverage = (v: unknown): string[] => validate("coverage/1", v);

/** Validate, then serialise (2-space JSON, trailing newline). Throws listing every error. */
export function writeArtifact<K extends SchemaId>(id: K, v: SchemaTypes[K] | Record<string, unknown>): string {
  const errs = validate(id, v);
  if (errs.length) throw new Error(`${id}: invalid artifact: ${errs.join("; ")}`);
  return `${JSON.stringify(v, null, 2)}\n`;
}

/** Parse and validate. Throws listing every error. */
export function readArtifact<K extends SchemaId>(id: K, text: string): SchemaTypes[K] {
  const v: unknown = JSON.parse(text);
  const errs = validate(id, v);
  if (errs.length) throw new Error(`${id}: invalid artifact: ${errs.join("; ")}`);
  return v as SchemaTypes[K];
}
