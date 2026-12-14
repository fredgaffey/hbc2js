#!/usr/bin/env node
// @ts-nocheck -- throwaway E2-AI truth check (spec 37 §12.7): Metro factory parameters, run by node type stripping
//   node tools/types/e2-ai-factory-truth.ts <E2 work root containing T/ and ai/>
import { readFileSync } from "node:fs";
import { judge } from "./type-kinds.ts";
const [E] = process.argv.slice(2);
const sample = JSON.parse(readFileSync(`${E}/ai/sample.json`, "utf8"));
const gate = JSON.parse(readFileSync(`${E}/ai/gate.json`, "utf8")); const live = new Set(gate.live);
const res = JSON.parse(readFileSync(`${E}/ai/suggest.json`, "utf8")); const by = new Map();
for (const r of res) for (const [k, v] of Object.entries(r.json ?? {})) by.set(Number(String(k).replace(/\D/g, "")), v);
// Metro factory signature (RN 0.72): global, require, importDefault, importAll, module, exports, dependencyMap
const TRUTH = ["object", "Function", "Function", "Function", "object", "object", "number[]"];
const rows = [];
for (const f of sample) {
  const src = readFileSync(`${E}/T/${f.file}`, "utf8");
  if (!new RegExp(`__hbc\\.define\\(_fn${f.fn},`).test(src) || f.params.length !== 7) continue;
  f.params.forEach((p, i) => { const t = by.get(f.fn)?.[p]; if (!t || /^(any|\*|unknown)$/.test(t.trim())) return; rows.push({ fn: f.fn, i, p, ai: t, src: TRUTH[i], live: live.has(f.fn), ...judge(t, TRUTH[i]) }); });
}
const v = rows.filter((r) => r.live);
console.log(`factories=${new Set(rows.map((r) => r.fn)).size} proposedNonAny=${rows.length} staticPass=${v.length}`, JSON.stringify(v.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] ?? 0) + 1), a), {})));
for (const r of v.filter((r) => r.verdict !== "ok")) console.log(r.verdict, `fn#${r.fn}`, r.i, r.p, "ai=" + r.ai, "truth=" + r.src);
