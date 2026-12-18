// Crawl trace normaliser (crawler build plan T07; spec-ui-crawler §6.2).
//
// Input: one side's crawl trace, an ordered list of records (`k` = kind). The episode runner (T21)
// produces it from the prelude (T18); the record shapes it must use are `CrawlRecord` below. Output:
// the trace cut into segments (segment 0 = boot + run; `crawl.event i` starts segment i + 1, the effect
// of action i) and, per segment, one projection per stream (ui / native / network / error / log /
// target). The rules are symmetric: both sides go through exactly this function, and two sides are
// equivalent on a stream when the projections are deep-equal.
//
// Normalisation:
//   - React tags: every `ui.op` is applied to a tree.js op model for the whole trace, which renumbers
//     tags by first appearance (root = 0); host nodes ({"__hbcNode": n}, or {"ref": k} = the value
//     ui.op k returned) print as {"$node": canonicalTag}. A root commit (Fabric completeRoot, Paper
//     setChildren / manageChildren on a committed root) adds a {"tree": sha256} record of the
//     canonical committed tree.
//   - `requestId` / `socketId` (object keys, and the positional ids of Networking calls) are renumbered
//     by order of first appearance, per side.
//   - Numeric fields named `timestamp` / `timeStamp` or ending in `At` become the delta from the
//     segment start (the `t` of its `crawl.event`; 0 for segment 0).
//   - Networking.sendRequest projects to the network stream only: method, normalised URL (WHATWG
//     href), headers minus VOLATILE_HEADERS (names lower-cased, sorted), body SHA-256, responseType.
//   - Errors: name + fatal flag only (message and stack are never compared). Logs: the ordered level
//     list (compared as a count per level, hard) and the message text (soft, compared by value,
//     reported redacted).
import { createHash } from "node:crypto";
import { loadShared } from "./shared/load.ts";
import type { Arch, OpModel, TreeApi } from "./shared/tree.js";
import type { Json } from "./schema.ts";

export type TargetStatus = "ok" | "unresolved" | "ambiguous";
export type CrawlRecord =
  | { k: "crawl.event"; i: number; t?: number }
  | { k: "crawl.settled"; i: number; t?: number }
  | { k: "crawl.target"; i: number; status: TargetStatus }
  /** UIManager / nativeFabricUIManager op; an argument {"ref": k} is the value ui.op k returned. */
  | { k: "ui.op"; op: string; args: Json[] }
  /** Any other native module call, `Module.method`. */
  | { k: "native"; fn: string; args: Json[] }
  | { k: "err"; phase?: string; name: string; message?: string; fatal?: boolean; stack?: string }
  | { k: "log"; level: number | string; text?: string }
  | { k: "limit"; why: string }
  | { k: "end" }
  /** anything else (meta, crawl.cov, tick, ...) is not compared */
  | { k: string; [key: string]: unknown };

export const STREAM_ORDER = ["target", "error", "ui", "native", "network", "log"] as const;
export type StreamName = (typeof STREAM_ORDER)[number];

export interface Segment {
  index: number;
  /** index into the sequence's actions; null for segment 0 */
  actionIndex: number | null;
  target: Json[];
  error: Json[];
  ui: Json[];
  native: Json[];
  network: Json[];
  /** ordered levels; the hard comparison is the count per level */
  log: Json[];
  /** soft: ordered log message texts (null when the record carried none) */
  logText: (string | null)[];
  /** a fatal error was recorded in this segment */
  fatal: boolean;
}
export interface NormalisedTrace {
  segments: Segment[];
  /** an `end` record was seen and no `limit` record */
  complete: boolean;
  /** an `err` record with phase "boot" */
  bootThrow: boolean;
  limit: string | null;
}

/** Request headers that may legitimately differ per run; dropped before comparison. */
export const VOLATILE_HEADERS: ReadonlySet<string> = new Set([
  "date", "traceparent", "tracestate", "baggage", "sentry-trace", "x-request-id", "x-correlation-id",
]);

const NET_RE = /(?:^|\.)(?:Networking|RCTNetworking|NativeNetworkingAndroid|NativeNetworkingIOS)\.(\w+)$/;
const TIME_KEY = /^(?:timestamp|timeStamp)$|At$/;

const tree = loadShared<TreeApi>("tree");
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deterministic JSON text: object keys sorted at every level. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(",")}]`;
  if (isObj(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

function emptySegment(index: number): Segment {
  return {
    index, actionIndex: index === 0 ? null : index - 1,
    target: [], error: [], ui: [], native: [], network: [], log: [], logText: [], fatal: false,
  };
}

export function normaliseTrace(records: readonly CrawlRecord[], arch: Arch): NormalisedTrace {
  const model: OpModel = tree.createModel(arch);
  const ids: Record<"requestId" | "socketId", Map<string, number>> = { requestId: new Map(), socketId: new Map() };
  const renumber = (kind: "requestId" | "socketId", v: unknown): unknown => {
    if (typeof v !== "number" && typeof v !== "string") return v;
    const m = ids[kind];
    const key = `${typeof v}:${String(v)}`;
    if (!m.has(key)) m.set(key, m.size);
    return m.get(key)!;
  };
  let segStart = 0;
  /** requestId / socketId keys renumbered, time keys as deltas, host nodes as canonical tags. */
  const norm = (v: unknown, depth = 0): Json => {
    if (depth > 64) return "<deep>";
    if (typeof v === "function") return "<fn>";
    if (v === undefined) return null;
    if (v === null || typeof v !== "object") return v as Json;
    if (Array.isArray(v)) return v.map((x) => norm(x, depth + 1));
    if (typeof (v as Record<string, unknown>)["__hbcNode"] === "number") return tree.normValue(v, model) as Json;
    const out: Record<string, Json> = {};
    for (const k of Object.keys(v).sort()) {
      let x: unknown = (v as Record<string, unknown>)[k];
      if (x === undefined) continue;
      if (k === "requestId" || k === "socketId") x = renumber(k, x);
      else if (TIME_KEY.test(k) && typeof x === "number") x = x - segStart;
      out[k] = norm(x, depth + 1);
    }
    return out;
  };

  const segments: Segment[] = [emptySegment(0)];
  const seg = (i: number): Segment => {
    while (segments.length <= i) segments.push(emptySegment(segments.length));
    return segments[i]!;
  };
  let cur = segments[0]!;
  let ended = false;
  let limit: string | null = null;
  let bootThrow = false;

  for (const r of records) {
    switch (r.k) {
      case "crawl.event": {
        const e = r as { i: number; t?: number };
        cur = seg(e.i + 1);
        segStart = typeof e.t === "number" ? e.t : 0;
        break;
      }
      case "crawl.target": {
        const e = r as { i: number; status: TargetStatus };
        seg(e.i + 1).target.push({ i: e.i, status: e.status });
        break;
      }
      case "ui.op": {
        const e = r as { op: string; args: unknown[] };
        const args = (Array.isArray(e.args) ? e.args : []).map((x) =>
          isObj(x) && Object.keys(x).length === 1 && typeof x["ref"] === "number" ? model.results[x["ref"]] : x);
        const before = model.ops.length;
        model.apply(e.op, args);
        for (const o of model.ops.slice(before)) cur.ui.push(norm(o));
        const rootCommit = e.op === "completeRoot"
          || (arch === "paper" && (e.op === "setChildren" || e.op === "manageChildren")
            && model.committedRoots().includes(args[0] as number));
        if (rootCommit) {
          const t = model.committed(args[0] as number);
          cur.ui.push({ tree: t ? sha256(canonicalJson(norm(model.canonTree(t)))) : null });
        }
        break;
      }
      case "native": {
        const e = r as { fn: string; args: unknown[] };
        const args = Array.isArray(e.args) ? e.args.slice() : [];
        const net = NET_RE.exec(e.fn);
        if (net) {
          const m = net[1];
          if (m === "sendRequest") args[2] = renumber("requestId", args[2]);
          else if (m === "abortRequest") args[0] = renumber("requestId", args[0]);
        }
        if (net && net[1] === "sendRequest") cur.network.push(projectRequest(args, norm));
        else cur.native.push({ fn: e.fn, args: norm(args) });
        break;
      }
      case "err": {
        const e = r as { phase?: string; name: string; fatal?: boolean };
        if (e.phase === "boot") bootThrow = true;
        const fatal = e.fatal === true || e.phase === "boot";
        cur.error.push({ name: String(e.name), fatal });
        if (fatal) cur.fatal = true;
        break;
      }
      case "log": {
        const e = r as { level: number | string; text?: unknown };
        cur.log.push({ level: e.level });
        cur.logText.push(typeof e.text === "string" ? e.text : null);
        break;
      }
      case "limit":
        limit = String((r as { why?: unknown }).why ?? "limit");
        break;
      case "end":
        ended = true;
        break;
      default:
        break;
    }
  }
  return { segments, complete: ended && limit === null, bootThrow, limit };
}

function projectRequest(args: unknown[], norm: (v: unknown) => Json): Json {
  const [method, url, , headers, data, responseType] = args;
  const hdr: Record<string, Json> = {};
  if (isObj(headers)) {
    for (const k of Object.keys(headers).sort()) {
      const lk = k.toLowerCase();
      if (!VOLATILE_HEADERS.has(lk)) hdr[lk] = norm(headers[k]);
    }
  }
  return {
    method: typeof method === "string" ? method.toUpperCase() : norm(method),
    url: normaliseUrl(url),
    headers: hdr,
    bodySha256: data === undefined || data === null ? null : sha256(canonicalJson(norm(data))),
    responseType: norm(responseType),
  };
}

export function normaliseUrl(u: unknown): Json {
  if (typeof u !== "string") return u === undefined ? null : (u as Json);
  try { return new URL(u).href; } catch { return u; }
}
