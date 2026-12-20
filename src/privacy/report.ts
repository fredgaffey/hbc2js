// src/privacy/report.ts — builds the `hbc2js privacy-report` data model from
// decode-only evidence (docs/specs/37-privacy-report.md). Pure: no I/O; the
// caller (run.ts) supplies string-table hits, module ownership from `deps`,
// and APK facts. Every claim keeps the evidence it rests on.

import { ID_QUERY_PARAM, IDENTIFIER_SIGNATURES, identifierSignature, sdkForHost, sdkForNativeModuleString, sdkForPackage, sdkForSoLib, SDK_SIGNATURES } from "./signatures.ts";
import type { IdentifierKind, SdkCategory, SdkSignature } from "./signatures.ts";

export type Confidence = "high" | "medium" | "low";

export interface StringHit {
  readonly sid: number;
  readonly string: string;
  readonly fns: readonly number[];
  readonly bufferFns: readonly number[];
  readonly modules: readonly number[];
}

export interface KnownPackage {
  readonly name: string;
  readonly version: string | null;
  /** signature-match: bytecode signature DB; guess: string/native-module heuristics; hint: APK/manifest hint. */
  readonly how: "signature-match" | "guess" | "hint";
  readonly evidence?: readonly string[];
}

export interface ApkFacts {
  readonly packageName: string | null;
  readonly permissions: readonly string[];
  readonly nativeLibs: readonly string[];
  readonly manifestSource: "axml" | "aapt" | "heuristic";
  readonly bundleEntry: string;
  readonly otherBundles: readonly string[];
}

export interface BuildInput {
  readonly input: string;
  readonly bundlePath: string;
  readonly facts: { readonly hbcVersion: number; readonly functions: number; readonly strings: number; readonly modules: number; readonly undecodable: number; readonly reactNativeVersion: string | null; readonly reactNativeVersionSource: string | null };
  readonly hits: readonly StringHit[];
  /** Metro module id -> "package@version" from `deps` signature matches. */
  readonly ownerOfModule: ReadonlyMap<number, string> | null;
  readonly packages: readonly KnownPackage[] | null;
  readonly apk: ApkFacts | null;
  readonly notes: readonly string[];
  readonly table?: readonly SdkSignature[];
  /** Function id -> Metro module id (from findStringUses), to pick a function inside a module. */
  readonly moduleOfFn?: ReadonlyMap<number, number>;
  /** First caller of a function (a bytecode scan, see src/find-callers.ts), or undefined. */
  readonly initSiteOf?: (fn: number) => { readonly fn: number; readonly kind: string } | undefined;
}

export type UrlUse = "code" | "literal" | "string-only" | "link-or-doc";

export interface UrlRow {
  readonly sid: number;
  readonly url: string;
  readonly use: UrlUse;
  readonly fns: readonly number[];
  readonly literalIn: readonly number[];
  readonly modules: readonly number[];
  readonly owners: readonly string[];
  readonly idParam: boolean;
}

export interface HostRow {
  readonly host: string;
  readonly sdk: string | null;
  readonly urls: readonly UrlRow[];
  readonly counts: Readonly<Record<UrlUse, number>>;
}

export interface Evidence {
  readonly kind: "package" | "native-module" | "so-lib" | "host";
  readonly detail: string;
  readonly confidence: Confidence;
  readonly fns?: readonly number[];
  readonly modules?: readonly number[];
}

export interface SdkRow {
  readonly id: string;
  readonly name: string;
  readonly categories: readonly SdkCategory[];
  readonly confidence: Confidence;
  readonly evidence: readonly Evidence[];
}

export interface IdentifierRow {
  readonly name: string;
  readonly kind: IdentifierKind;
  readonly shape: "api" | "key";
  readonly note?: string;
  /** Functions that load the name (API tables excluded, see apiTables). */
  readonly fns: readonly number[];
  readonly literalIn: readonly number[];
  readonly modules: readonly number[];
  readonly owners: readonly string[];
  readonly confidence: Confidence;
}

export interface FlowRow {
  readonly identifier: string;
  readonly host: string;
  readonly url: string;
  readonly scope: "url-query-param" | "same-function" | "same-module";
  readonly where: number;
  readonly confidence: Confidence;
}

export interface CloserLook {
  readonly why: string;
  readonly command: string;
}

export interface PermissionRow {
  readonly name: string;
  readonly sensitive: string | null;
}

export interface PrivacyReport {
  readonly schema: "hbc2js.privacy-report/1";
  readonly input: string;
  readonly bundle: string;
  readonly facts: BuildInput["facts"] & { readonly appPackage: string | null; readonly bundleEntry: string | null; readonly otherBundles: readonly string[] };
  readonly endpoints: readonly HostRow[];
  readonly sdks: readonly SdkRow[];
  readonly identifiers: readonly IdentifierRow[];
  /** Every SDK signature that was tested, with whether it matched (so zero is visible). */
  readonly sdksTested: readonly { readonly id: string; readonly name: string; readonly matched: boolean }[];
  /** Functions naming >= API_TABLE_MIN distinct identifier APIs: a library's
   *  export/method table (e.g. a device-info module), listed once instead of per name. */
  readonly apiTables: readonly { readonly fn: number; readonly module: number | null; readonly names: readonly string[] }[];
  readonly flows: readonly FlowRow[];
  readonly permissions: { readonly source: "axml" | "aapt" | "heuristic" | "none"; readonly rows: readonly PermissionRow[] };
  readonly closerLook: readonly CloserLook[];
  readonly searched: readonly string[];
  readonly notSearched: readonly string[];
  /** Limits that change how to read every section (shown before section 1). */
  readonly caveats: readonly string[];
  readonly notes: readonly string[];
}

const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`\\)\]}]+/gi;
const BARE_HOST_RE = /^(?:[a-z0-9-]+\.)+(?:com|net|io|org|co|app|dev|cloud|ai|eu|us)$/i;

/** Hosts whose URLs are documentation, XML namespaces or issue links, not endpoints. */
const DOC_HOSTS: readonly string[] = [
  "w3.org", "reactjs.org", "react.dev", "fb.me", "github.com", "npmjs.com", "npmjs.org", "developer.mozilla.org", "stackoverflow.com",
  "schemas.android.com", "ns.adobe.com", "purl.org", "json-schema.org", "reactnative.dev", "facebook.github.io", "expo.fyi", "docs.expo.dev",
  "git.io", "github.io", "developer.apple.com", "developer.android.com", "xmlns.com", "example.com", "example.org", "localhost",
];

export function hostOf(url: string): string | null {
  const m = /^[a-z]+:\/\/(?:[^/?#@]*@)?([^/?#:@]+)/i.exec(url);
  const host = m?.[1]?.toLowerCase() ?? null;
  // F10: a templated host ("{region}.api.x.com") is a fragment, not an endpoint.
  return host !== null && host.includes(".") && !/[{}$]/.test(host) ? host : null;
}

function isDocHost(host: string): boolean {
  return DOC_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** URLs (and a bare-host literal) inside one string-table entry. */
export function urlsIn(s: string): string[] {
  const out = [...s.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:]+$/, ""));
  if (out.length === 0 && BARE_HOST_RE.test(s) && s.split(".").length >= 2) out.push(s.toLowerCase());
  return out;
}

export function classifyUrl(url: string, wholeString: string, hit: Pick<StringHit, "fns" | "bufferFns">): UrlUse {
  const host = hostOf(url.includes("://") ? url : `https://${url}`);
  if (host === null || isDocHost(host)) return "link-or-doc";
  // A link inside prose (an error message or a comment-like string).
  if (wholeString.length > 120 && /\s/.test(wholeString) && !wholeString.startsWith(url)) return "link-or-doc";
  if (hit.fns.length > 0) return "code";
  if (hit.bufferFns.length > 0) return "literal";
  return "string-only";
}

export function preview(s: string, max = 100): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

const SENSITIVE_PERMISSIONS: ReadonlyMap<string, string> = new Map([
  ["ACCESS_FINE_LOCATION", "precise location"], ["ACCESS_COARSE_LOCATION", "approximate location"], ["ACCESS_BACKGROUND_LOCATION", "background location"],
  ["CAMERA", "camera"], ["RECORD_AUDIO", "microphone"], ["READ_CONTACTS", "contacts"], ["WRITE_CONTACTS", "contacts"], ["GET_ACCOUNTS", "accounts on device"],
  ["READ_PHONE_STATE", "phone state / identifiers"], ["READ_PHONE_NUMBERS", "phone number"], ["CALL_PHONE", "place calls"], ["READ_CALL_LOG", "call log"],
  ["READ_SMS", "SMS"], ["RECEIVE_SMS", "SMS"], ["SEND_SMS", "SMS"], ["READ_CALENDAR", "calendar"], ["WRITE_CALENDAR", "calendar"],
  ["READ_EXTERNAL_STORAGE", "shared storage"], ["WRITE_EXTERNAL_STORAGE", "shared storage"], ["READ_MEDIA_IMAGES", "photos"], ["READ_MEDIA_VIDEO", "videos"], ["READ_MEDIA_AUDIO", "audio files"],
  ["BODY_SENSORS", "body sensors"], ["ACTIVITY_RECOGNITION", "physical activity"], ["BLUETOOTH_SCAN", "nearby devices"], ["BLUETOOTH_CONNECT", "nearby devices"], ["NEARBY_WIFI_DEVICES", "nearby devices"],
  ["QUERY_ALL_PACKAGES", "list of installed apps"], ["AD_ID", "advertising ID"], ["SYSTEM_ALERT_WINDOW", "draw over other apps"], ["READ_PRIVILEGED_PHONE_STATE", "device identifiers"],
]);

export function permissionSensitivity(perm: string): string | null {
  return SENSITIVE_PERMISSIONS.get(perm.slice(perm.lastIndexOf(".") + 1)) ?? null;
}

const RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };
function maxConf(a: Confidence, b: Confidence): Confidence {
  return RANK[a] >= RANK[b] ? a : b;
}

export const API_TABLE_MIN = 3;

export function buildPrivacyReport(inp: BuildInput): PrivacyReport {
  const table = inp.table ?? SDK_SIGNATURES;
  const B = inp.bundlePath;
  const ownerLabel = (m: number): string => (inp.ownerOfModule === null ? "not checked (--no-deps)" : (inp.ownerOfModule.get(m) ?? "unknown"));
  const ownersOf = (mods: readonly number[], fnCount = 1): string[] => (mods.length === 0 && fnCount > 0 ? ["global code (outside Metro modules)"] : [...new Set(mods.map(ownerLabel))]);

  // (2) endpoints
  const byHost = new Map<string, UrlRow[]>();
  for (const hit of inp.hits) {
    for (const url of urlsIn(hit.string)) {
      const host = hostOf(url.includes("://") ? url : `https://${url}`);
      if (host === null) continue;
      const row: UrlRow = { sid: hit.sid, url: preview(url), use: classifyUrl(url, hit.string, hit), fns: hit.fns, literalIn: hit.bufferFns, modules: hit.modules, owners: ownersOf(hit.modules, hit.fns.length + hit.bufferFns.length), idParam: ID_QUERY_PARAM.test(url) };
      const list = byHost.get(host) ?? [];
      if (!list.some((r) => r.sid === row.sid && r.url === row.url)) list.push(row);
      byHost.set(host, list);
    }
  }
  const endpoints: HostRow[] = [...byHost].map(([host, urls]) => {
    const counts = { code: 0, literal: 0, "string-only": 0, "link-or-doc": 0 };
    for (const u of urls) counts[u.use]++;
    return { host, sdk: sdkForHost(host, table)[0]?.id ?? null, urls, counts };
  });
  const weight = (h: HostRow) => h.counts.code * 4 + h.counts.literal * 3 + h.counts["string-only"];
  endpoints.sort((a, b) => weight(b) - weight(a) || a.host.localeCompare(b.host));

  // (3) SDKs
  const ev = new Map<string, Evidence[]>();
  const add = (sdk: SdkSignature, e: Evidence) => {
    const list = ev.get(sdk.id) ?? [];
    if (!list.some((x) => x.kind === e.kind && x.detail === e.detail)) list.push(e);
    ev.set(sdk.id, list);
  };
  for (const p of inp.packages ?? []) {
    for (const sdk of sdkForPackage(p.name, table)) {
      const conf: Confidence = p.how === "signature-match" ? "high" : p.how === "guess" ? "medium" : "low";
      add(sdk, { kind: "package", detail: `${p.name}${p.version !== null ? `@${p.version}` : ""} (${p.how === "signature-match" ? "bytecode signature match" : p.how === "guess" ? "deps guess" : "deps hint, from the same strings/hosts"}${p.evidence !== undefined && p.evidence.length > 0 ? `: ${preview(p.evidence.slice(0, 2).join("; "), 80)}` : ""})`, confidence: conf });
    }
  }
  for (const hit of inp.hits) {
    for (const { sdk, strong } of sdkForNativeModuleString(hit.string, table)) {
      const used = hit.fns.length + hit.bufferFns.length > 0;
      add(sdk, { kind: "native-module", detail: `string "${hit.string}" (native module name${strong ? "" : ", generic: may be a label"}${used ? "" : ", not loaded by any function"})`, confidence: strong && used ? "medium" : "low", fns: [...hit.fns, ...hit.bufferFns], modules: hit.modules });
    }
  }
  for (const lib of inp.apk?.nativeLibs ?? []) for (const sdk of sdkForSoLib(lib, table)) add(sdk, { kind: "so-lib", detail: `lib/*/${lib} in the APK`, confidence: "high" });
  for (const h of endpoints) {
    for (const sdk of sdkForHost(h.host, table)) {
      const live = h.urls.filter((u) => u.use === "code" || u.use === "literal");
      if (live.length === 0 && h.counts["string-only"] === 0) continue;
      add(sdk, { kind: "host", detail: `${h.host} (${h.counts.code} in code, ${h.counts.literal} in literals, ${h.counts["string-only"]} string-only)`, confidence: live.length > 0 ? "medium" : "low", fns: [...new Set(live.flatMap((u) => [...u.fns, ...u.literalIn]))], modules: [...new Set(live.flatMap((u) => u.modules))] });
    }
  }
  const sdks: SdkRow[] = [];
  for (const sdk of table) {
    const evidence = ev.get(sdk.id);
    if (evidence === undefined) continue;
    let conf: Confidence = evidence.reduce<Confidence>((c, e) => maxConf(c, e.confidence), "low");
    const kinds = new Set(evidence.filter((e) => e.confidence !== "low").map((e) => e.kind));
    if (kinds.size >= 2) conf = "high";
    sdks.push({ id: sdk.id, name: sdk.name, categories: sdk.categories, confidence: conf, evidence });
  }
  sdks.sort((a, b) => RANK[b.confidence] - RANK[a.confidence] || a.name.localeCompare(b.name));

  // (4) identifiers
  const apiNamesByFn = new Map<number, Set<string>>();
  for (const hit of inp.hits) {
    const sig = identifierSignature(hit.string);
    if (sig === undefined || sig.shape !== "api") continue;
    for (const f of [...hit.fns, ...hit.bufferFns]) {
      const set = apiNamesByFn.get(f) ?? new Set();
      set.add(sig.name);
      apiNamesByFn.set(f, set);
    }
  }
  const apiTables = [...apiNamesByFn].filter(([, names]) => names.size >= API_TABLE_MIN).map(([fn, names]) => ({ fn, module: inp.moduleOfFn?.get(fn) ?? null, names: [...names].sort() }));
  const tableFns = new Set(apiTables.map((t) => t.fn));
  const identifiers: IdentifierRow[] = [];
  for (const hit of inp.hits) {
    const sig = identifierSignature(hit.string);
    if (sig === undefined) continue;
    identifiers.push({ name: sig.name, kind: sig.kind, shape: sig.shape, ...(sig.note !== undefined ? { note: sig.note } : {}), fns: hit.fns.filter((f) => !tableFns.has(f)), literalIn: hit.bufferFns.filter((f) => !tableFns.has(f)), modules: hit.modules, owners: ownersOf(hit.modules, hit.fns.length + hit.bufferFns.length), confidence: "low" });
  }

  // high-signal: an identifier read and an endpoint URL in one function / module
  const flows: FlowRow[] = [];
  const liveUrls = endpoints.flatMap((h) => h.urls.filter((u) => u.use === "code" || u.use === "literal").map((u) => ({ host: h.host, u })));
  for (const { host, u } of liveUrls) {
    if (u.idParam) flows.push({ identifier: ID_QUERY_PARAM.exec(u.url)![1]!, host, url: u.url, scope: "url-query-param", where: u.fns[0] ?? u.literalIn[0]!, confidence: "high" });
  }
  for (const id of identifiers) {
    const idFns = new Set([...id.fns, ...id.literalIn]);
    if (idFns.size === 0) continue;
    for (const { host, u } of liveUrls) {
      const fn = [...u.fns, ...u.literalIn].find((f) => idFns.has(f));
      if (fn !== undefined) {
        flows.push({ identifier: id.name, host, url: u.url, scope: "same-function", where: fn, confidence: id.shape === "api" && id.note === undefined ? "high" : "medium" });
        continue;
      }
      const mod = u.modules.find((m) => id.modules.includes(m));
      if (mod !== undefined && id.shape === "api") flows.push({ identifier: id.name, host, url: u.url, scope: "same-module", where: mod, confidence: "low" });
    }
  }
  const scopeRank = { "url-query-param": 0, "same-function": 1, "same-module": 2 };
  flows.sort((a, b) => scopeRank[a.scope] - scopeRank[b.scope] || RANK[b.confidence] - RANK[a.confidence]);

  // identifier confidence: high/medium when read where an endpoint URL is built;
  // inside an identified library package it is the library's own business (low);
  // otherwise an API name is medium and a field name low.
  const isPackage = (o: string) => /@/.test(o.slice(1)) && !o.startsWith("not checked");
  for (let i = 0; i < identifiers.length; i++) {
    const id = identifiers[i]!;
    const near = flows.find((f) => f.identifier === id.name && f.scope !== "same-module" && [...id.fns, ...id.literalIn].includes(f.where));
    const confidence: Confidence = near !== undefined ? near.confidence : id.owners.length > 0 && id.owners.every(isPackage) ? "low" : id.shape === "api" && id.fns.length + id.literalIn.length > 0 ? "medium" : "low";
    identifiers[i] = { ...id, confidence };
  }
  // F5 ranking: confidence, then API names before field names, then more loading functions.
  identifiers.sort((a, b) => RANK[b.confidence] - RANK[a.confidence] || (a.shape === b.shape ? 0 : a.shape === "api" ? -1 : 1) || b.fns.length - a.fns.length || a.name.localeCompare(b.name));

  // (5) permissions
  const permissions = inp.apk === null ? { source: "none" as const, rows: [] } : { source: inp.apk.manifestSource, rows: inp.apk.permissions.map((name) => ({ name, sensitive: permissionSensitivity(name) })) };

  // (6) closer look
  const closer: CloserLook[] = [];
  const seen = new Set<number>();
  const look = (fn: number | undefined, why: string) => {
    if (fn === undefined || seen.has(fn) || closer.length >= 25) return;
    seen.add(fn);
    closer.push({ why, command: `hbc2js decompile ${B} --fn ${fn}` });
  };
  for (const f of flows) {
    if (f.scope !== "same-module") look(f.where, f.scope === "url-query-param" ? `URL to ${f.host} carries an identifier query parameter (${f.identifier}=): what value is appended?` : `reads/names ${f.identifier} and builds a URL to ${f.host} in the same function: is the identifier sent?`);
  }
  for (const f of flows.filter((x) => x.scope === "same-module")) {
    const id = identifiers.find((i) => i.name === f.identifier && i.modules.includes(f.where));
    look(id?.fns.find((fn) => inp.moduleOfFn === undefined || inp.moduleOfFn.get(fn) === f.where), `${f.identifier} is read in module ${f.where}, which also builds a URL to ${f.host}: follow the value`);
  }
  for (const s of sdks) {
    const e = s.evidence.find((x) => x.fns !== undefined && x.fns.length > 0);
    const bind = e?.fns?.[0];
    const what = "is it initialised, and with which options (enabled flags, PII/IP collection, sample rates)?";
    if (bind === undefined) continue;
    // F8: the evidence function is usually the SDK's native binding; climb to its first caller
    // outside the SDK's own module (the start/init call site).
    let at = bind;
    const home = inp.moduleOfFn?.get(bind);
    for (let hop = 0; hop < 3 && inp.initSiteOf !== undefined; hop++) {
      const c = inp.initSiteOf(at);
      if (c === undefined || c.fn === at) break;
      at = c.fn;
      if (home === undefined || inp.moduleOfFn?.get(at) !== home) break;
    }
    look(at, at === bind ? `${s.name}: binding function (no caller found); ${what}` : `${s.name}: init call site: first caller of fn ${bind}${home !== undefined ? ` outside module ${home}` : ""}; ${what}`);
  }
  // F5: a module holding a library method table is collapsed out of the closer look.
  const tableModules = new Set(apiTables.map((t) => t.module).filter((m): m is number => m !== null));
  for (const id of identifiers.filter((i) => i.shape === "api" && i.owners.some((o) => o === "unknown") && !i.modules.some((m) => tableModules.has(m)))) look(id.fns[0], `${id.name} called from app code or a package deps did not identify: where does the value go?`);

  const nIdNames = IDENTIFIER_SIGNATURES.length;
  const searched = [
    `string table: all ${inp.facts.strings} strings scanned for URLs (http/https/ws/wss), bare host names, ${table.reduce((n, s) => n + s.nativeModules.length + (s.weakNativeModules?.length ?? 0), 0)} SDK native-module names and ${nIdNames} identifier API/field names`,
    `bytecode: ${inp.facts.functions - inp.facts.undecodable} of ${inp.facts.functions} functions decoded for string loads and object/array literal buffers (no decompile)`,
    `SDK table: ${table.length} SDKs (${table.map((s) => s.name).join(", ")})`,
    inp.packages === null ? "npm packages: not identified (--no-deps)" : `npm packages: hbc2js deps (offline bytecode signature match + guesses), ${inp.packages.length} package(s) found`,
    inp.apk === null ? "APK: not given (bundle input): no permissions or .so names" : `APK: ${inp.apk.nativeLibs.length} .so names; manifest permissions via ${inp.apk.manifestSource === "axml" ? "the binary-XML manifest parser" : inp.apk.manifestSource === "aapt" ? "aapt" : "a heuristic string scan (manifest not parseable as binary XML, no aapt on PATH)"}`,
  ];
  const notSearched = [
    "strings built at runtime (hosts assembled by concatenation, remote config, server-sent URLs)",
    "what is actually sent: presence of an SDK or identifier API is not proof of collection; read the functions listed under 'Needs a closer look'",
  ];
  const caveats = ["This report covers the JavaScript bundle only. Java/Kotlin (dex) and native (.so) code is not analysed: an SDK or identifier read used only from native code shows up here at most by .so name or package evidence, so an empty section is not a clean bill of health."];
  return {
    schema: "hbc2js.privacy-report/1",
    input: inp.input,
    bundle: B,
    facts: { ...inp.facts, appPackage: inp.apk?.packageName ?? null, bundleEntry: inp.apk?.bundleEntry ?? null, otherBundles: inp.apk?.otherBundles ?? [] },
    endpoints,
    sdks,
    identifiers,
    sdksTested: table.map((s) => ({ id: s.id, name: s.name, matched: ev.has(s.id) })),
    apiTables,
    flows: flows.slice(0, 100),
    permissions,
    closerLook: closer,
    searched,
    notSearched,
    caveats,
    notes: inp.notes,
  };
}
