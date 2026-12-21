// src/privacy/format.ts — the Markdown view of a PrivacyReport. The default
// view keeps library noise out: hosts with no code/literal use and
// documentation links are summarised as counts; `all: true` lists them.

import type { PrivacyReport, UrlRow } from "./report.ts";

function list(ns: readonly number[], max = 6): string {
  if (ns.length === 0) return "-";
  return ns.length <= max ? ns.join(",") : `${ns.slice(0, max).join(",")},… (${ns.length})`;
}

function where(u: { readonly fns: readonly number[]; readonly literalIn: readonly number[]; readonly modules: readonly number[] }): string {
  const parts: string[] = [];
  if (u.fns.length > 0) parts.push(`fn ${list(u.fns)}`);
  if (u.literalIn.length > 0) parts.push(`literal in fn ${list(u.literalIn)}`);
  if (parts.length === 0) parts.push("data-only reference (no function loads it)");
  parts.push(`module ${list(u.modules)}`);
  return parts.join("; ");
}

export function formatPrivacyReport(r: PrivacyReport, opts: { readonly all?: boolean } = {}): string {
  const out: string[] = [];
  const f = r.facts;
  out.push(`# Privacy report: ${r.input}`, "");
  out.push("Static evidence from the bytecode and APK, no decompile and no network. Presence is not proof of collection; confidence is marked per item.", "");
  for (const c of r.caveats) out.push(`**Caveat:** ${c}`, "");
  out.push("## 1. App facts", "");
  if (f.appPackage !== null) out.push(`- App package: ${f.appPackage}`);
  if (f.bundleEntry !== null) out.push(`- Bundle: ${f.bundleEntry}${f.otherBundles.length > 0 ? ` (also present: ${f.otherBundles.join(", ")})` : ""}; extracted for the commands below as \`${r.bundle}\``);
  out.push(`- HBC version ${f.hbcVersion}; React Native ${f.reactNativeVersion ?? "unknown"}${f.reactNativeVersionSource !== null && f.reactNativeVersion !== null ? ` (${f.reactNativeVersionSource})` : ""}`);
  out.push(`- ${f.functions} functions, ${f.modules} Metro modules, ${f.strings} strings${f.undecodable > 0 ? `; ${f.undecodable} functions could not be decoded` : ""}`, "");

  out.push("## 2. Network endpoints", "");
  const live = r.endpoints.filter((h) => h.counts.code + h.counts.literal > 0);
  const quiet = r.endpoints.filter((h) => h.counts.code + h.counts.literal === 0);
  if (live.length === 0) out.push("No URL or host literal is loaded by any function or literal buffer.");
  for (const h of opts.all === true ? r.endpoints : live) {
    out.push(`### ${h.host}${h.sdk !== null ? ` (SDK: ${h.sdk})` : ""}`);
    out.push(`${h.counts.code} in code, ${h.counts.literal} in object/array literals, ${h.counts["string-only"]} string-only, ${h.counts["link-or-doc"]} links/docs`, "");
    const shown = opts.all === true ? h.urls : h.urls.filter((u: UrlRow) => u.use === "code" || u.use === "literal");
    for (const u of shown.slice(0, 8)) out.push(`- \`${u.url}\` [${u.use}${u.idParam ? ", IDENTIFIER QUERY PARAM" : ""}] ${where(u)}; owner: ${u.owners.join(" / ") || "-"}`);
    if (shown.length > 8) out.push(`- … ${shown.length - 8} more (--json for all)`);
    out.push("");
  }
  if (opts.all !== true && quiet.length > 0) {
    const docOnly = quiet.filter((h) => h.counts["string-only"] === 0);
    const strOnly = quiet.filter((h) => h.counts["string-only"] > 0);
    if (strOnly.length > 0) out.push(`Not shown: ${strOnly.length} host(s) only in strings no function loads: ${strOnly.slice(0, 12).map((h) => h.host).join(", ")}${strOnly.length > 12 ? ", …" : ""}. Use --all or --json.`, "");
    if (docOnly.length > 0) out.push(`${docOnly.length} documentation-link host(s) omitted (--all or --json lists them).`, "");
  }

  out.push("## 3. SDKs (crash reporting, analytics, ads, attribution, A/B, push)", "");
  if (r.sdks.length === 0) out.push("None of the SDKs in the signature table matched (see 'What was searched').");
  for (const s of r.sdks) {
    out.push(`- **${s.name}** [${s.categories.join(", ")}], confidence ${s.confidence}`);
    for (const e of s.evidence) out.push(`  - ${e.kind}: ${e.detail}${e.fns !== undefined && e.fns.length > 0 ? `; fn ${list(e.fns)}` : ""}${e.modules !== undefined && e.modules.length > 0 ? `; module ${list(e.modules)}` : ""} (${e.confidence})`);
  }
  const untested = r.sdksTested.filter((t) => !t.matched);
  out.push(`Tested, no evidence found (${untested.length} of ${r.sdksTested.length} signatures): ${untested.map((t) => t.name).join(", ") || "-"}`);
  out.push("");

  out.push("## 4. Device identifiers and sensitive APIs", "");
  if (r.flows.length > 0) {
    out.push("**Identifier near a network endpoint (high-signal):**");
    for (const fl of r.flows.slice(0, 15)) out.push(`- ${fl.identifier} -> ${fl.host} (\`${fl.url}\`): ${fl.scope} ${fl.scope === "same-module" ? "module" : "fn"} ${fl.where} (${fl.confidence})`);
    if (r.flows.length > 15) out.push(`- … ${r.flows.length - 15} more (--json)`);
    out.push("");
  }
  for (const t of r.apiTables) out.push(`- fn ${t.fn} (module ${t.module ?? "-"}) names ${t.names.length} identifier APIs at once (${t.names.slice(0, 6).join(", ")}${t.names.length > 6 ? ", …" : ""}): a library's method/export table, not a read; the rows below exclude it`);
  const ids = r.identifiers.filter((i) => opts.all === true || i.fns.length + i.literalIn.length > 0);
  if (ids.length === 0) out.push("No identifier API or field name from the table is loaded by any function.");
  for (const i of ids.slice(0, 30)) out.push(`- ${i.name} [${i.kind}, ${i.shape === "api" ? "API name" : "field name, weaker"}${i.note !== undefined ? `; ${i.note}` : ""}]: ${where(i)}; owner: ${i.owners.join(" / ") || "-"}; confidence ${i.confidence}`);
  if (ids.length > 30) out.push(`- … ${ids.length - 30} more (--json)`);
  out.push("");

  out.push("## 5. Permissions", "");
  if (r.permissions.source === "none") out.push("Not available (bundle input; pass the .apk to read the manifest).");
  else {
    if (r.permissions.source === "heuristic") out.push("(read with a heuristic manifest string scan: may miss or over-report; the manifest was not parseable as binary XML)");
    const sens = r.permissions.rows.filter((p) => p.sensitive !== null);
    for (const p of sens) out.push(`- ${p.name}: ${p.sensitive}`);
    const rest = r.permissions.rows.filter((p) => p.sensitive === null);
    if (rest.length > 0) out.push(`- other: ${rest.map((p) => p.name.replace(/^android\.permission\./, "")).join(", ")}`);
    if (r.permissions.rows.length === 0) out.push("No permissions found.");
  }
  out.push("");

  out.push("## 6. Needs a closer look", "");
  if (r.closerLook.length === 0) out.push("Nothing specific.");
  for (const c of r.closerLook) out.push(`- ${c.why}\n  \`${c.command}\``);
  out.push("");

  out.push("## What was searched", "");
  for (const s of r.searched) out.push(`- ${s}`);
  out.push("", "Not searched:");
  for (const s of r.notSearched) out.push(`- ${s}`);
  if (r.notes.length > 0) {
    out.push("", "Notes:");
    for (const n of r.notes) out.push(`- ${n}`);
  }
  return `${out.join("\n")}\n`;
}
