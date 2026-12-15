#!/usr/bin/env node
// @ts-nocheck -- throwaway experiment driver (spec 37 §6.2 E2-AI); run by node type stripping
//
//   node tools/types/e2-ai.ts sample  <exportDir> <work>   pick 200 functions with an `any` parameter
//   node tools/types/e2-ai.ts suggest <work> [--jobs 4]     ask Haiku via `claude -p` (spec 28 argv), 10 fns per call
//   node tools/types/e2-ai.ts gate    <exportDir> <work>    static gate (§4.2-1): annotate a copy, tsc, reject growth
//   node tools/types/e2-ai.ts truth   <exportDir> <work>    misleading rate M against RN's Flow-typed sources
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, cpSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { spawn } from "node:child_process";
import ts from "typescript";
import { claudeCliArgs } from "../../src/workers/backends/claude-cli.ts";
import { judge } from "./type-kinds.ts";
import { applyPassThrough } from "./pass-through.ts";
import { FlowResolver, cpUpper, effectiveName, flowFunctions, nameAgreement, pair, truthFor } from "./flow-truth.ts";

const [phase, a1, a2] = process.argv.slice(2);
const SEED = 1214;
const rnd = (() => { let s = SEED; return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); })();

function program(dir) {
  const cfg = ts.parseJsonConfigFileContent(ts.readConfigFile(join(dir, "tsconfig.json"), ts.sys.readFile).config, ts.sys, dir);
  return ts.createProgram(cfg.fileNames, { ...cfg.options, noEmit: true });
}
const ours = (sf) => !sf.isDeclarationFile && !sf.fileName.includes("/node_modules/") && /\/src\//.test(sf.fileName);
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const fnLabel = (sf, n) => { const m = /\/\/ fn#(\d+) "([^"]*)"/.exec(sf.text.slice(n.getStart(sf), Math.min(n.end, n.getStart(sf) + 400))); return m ? { fn: Number(m[1]), name: m[2] } : null; };

function scanCandidates(dir) {
  const prog = program(dir); const ch = prog.getTypeChecker(); const all = [];
  for (const sf of prog.getSourceFiles().filter(ours)) {
    const visit = (n) => {
      if (isFn(n) && n.parameters.length > 0) {
        const lab = fnLabel(sf, n);
        const anyParams = n.parameters.filter((p) => ts.isIdentifier(p.name) && !p.dotDotDotToken && (ch.getTypeAtLocation(p.name).flags & ts.TypeFlags.Any)).map((p) => p.name.text);
        if (lab && anyParams.length === n.parameters.length && n.parameters.every((p) => ts.isIdentifier(p.name))) {
          const file = relative(dir, sf.fileName); const text = sf.text.slice(n.getStart(sf), n.end);
          all.push({ file, fn: lab.fn, name: lab.name, start: n.getStart(sf), params: anyParams, lines: text.split("\n").length, app: !file.includes("_vendor/") });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return all;
}

if (phase === "sample") {
  const all = scanCandidates(a1);
  // app code first (spec 28 scope), then named vendor functions of 2..80 lines, seeded shuffle
  const app = all.filter((f) => f.app);
  const pool = all.filter((f) => !f.app && f.name !== "" && f.lines <= 80);
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const sample = [...app, ...pool].slice(0, 200);
  mkdirSync(a2, { recursive: true });
  writeFileSync(join(a2, "sample.json"), JSON.stringify(sample, null, 1));
  console.log(`candidates=${all.length} app=${app.length} vendorPool=${pool.length} sample=${sample.length} anyPositions=${sample.reduce((s, f) => s + f.params.length, 0)}`);
}

const SYSTEM = `You add JSDoc parameter types to JavaScript decompiled from Hermes bytecode of a React Native 0.72 app (React 18). For each function you get, propose a TypeScript type (JSDoc syntax, usable in checkJs) for EVERY listed parameter, from how the parameter is used. Use only built-in types (number, string, boolean, Function, object, any[], Array<T>, {k: T}, unions, Promise<T>, Error); no imported or invented type names. If the evidence is weak, answer "any". Reply with ONLY one JSON object: {"<fn id>": {"<param>": "<type>", ...}, ...}.`;

if (phase === "suggest") {
  const work = a1; const jobs = Number(process.argv[process.argv.indexOf("--jobs") + 1] || 4);
  const sample = JSON.parse(readFileSync(join(work, "sample.json"), "utf8"));
  const exportDir = JSON.parse(readFileSync(join(work, "meta.json"), "utf8")).exportDir;
  const batches = []; for (let i = 0; i < sample.length; i += 10) batches.push(sample.slice(i, i + 10));
  const args = claudeCliArgs({ model: "haiku", claudeBin: "claude" }, SYSTEM);
  const run = (prompt) => new Promise((res) => {
    const c = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] }); let o = "", e = "";
    c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (e += d)); c.on("close", (code) => res({ code, o, e })); c.stdin.end(prompt);
  });
  const fromIdx = process.argv.includes("--from") ? Number(process.argv[process.argv.indexOf("--from") + 1]) : 0;
  const results = fromIdx ? JSON.parse(readFileSync(join(work, "suggest.json"), "utf8")).slice(0, fromIdx / 10) : new Array(batches.length);
  let next = fromIdx / 10;
  async function worker() {
    while (next < batches.length) {
      const bi = next++; const b = batches[bi];
      const prompt = b.map((f) => { const src = readFileSync(join(exportDir, f.file), "utf8"); const body = src.slice(f.start).split("\n").slice(0, 80).join("\n"); return `### fn#${f.fn} params: ${f.params.join(", ")}\n${body}`; }).join("\n\n");
      let attempt = 0, r, parsed = null, err = null;
      while (attempt < 2 && parsed === null) {
        attempt++; r = await run(prompt);
        try { const j = JSON.parse(r.o); if (j.is_error) throw new Error("is_error " + String(j.result).slice(0, 200)); const m = /\{[\s\S]*\}/.exec(j.result); parsed = { json: JSON.parse(m[0]), usage: j.usage, usd: j.total_cost_usd, promptChars: prompt.length, outChars: j.result.length }; }
        catch (x) { err = `${String(x.message).slice(0, 200)} code=${r.code} ${r.e.slice(0, 200)}`; }
      }
      results[bi] = parsed ? { ...parsed, attempts: attempt } : { error: err, attempts: attempt };
      console.log(`batch ${bi} ${parsed ? "ok" : "FAIL " + err} attempts=${attempt}`);
    }
  }
  await Promise.all(Array.from({ length: jobs }, worker));
  writeFileSync(join(work, "suggest.json"), JSON.stringify(results, null, 1));
}

function proposals(work) {
  const sample = JSON.parse(readFileSync(join(work, "sample.json"), "utf8"));
  const res = JSON.parse(readFileSync(join(work, "suggest.json"), "utf8"));
  const byFn = new Map(); for (const r of res) for (const [k, v] of Object.entries(r.json ?? {})) byFn.set(Number(String(k).replace(/\D/g, "")), v);
  // optional post-processing rules (work/rules.json): {"passThrough": true} -> forwarded-only params stay `any` (§12.7.1)
  const rules = existsSync(join(work, "rules.json")) ? JSON.parse(readFileSync(join(work, "rules.json"), "utf8")) : {};
  const exportDir = rules.passThrough ? JSON.parse(readFileSync(join(work, "meta.json"), "utf8")).exportDir : null;
  return sample.map((f) => { const v = byFn.get(f.fn) ?? {}; let types = {}; for (const p of f.params) { const t = typeof v[p] === "string" ? v[p].trim() : null; if (t && !/^(any|\*|unknown|\?)$/.test(t)) types[p] = t; } if (rules.passThrough && Object.keys(types).length) types = applyPassThrough(readFileSync(join(exportDir, f.file), "utf8"), f.start, types); return { ...f, types, answered: byFn.has(f.fn) }; });
}

if (phase === "gate") {
  const exportDir = a1, work = a2; const props = proposals(work);
  const base = program(exportDir); const key = (d) => `${relative(exportDir.replace(/T$/, "TA"), d.file.fileName).replace(/^\.\.\/T\//, "")}|${d.file.getLineAndCharacterOfPosition(d.start).line}|${d.code}|${d.file.text.slice(d.start, d.start + d.length)}`;
  const baseKeys = new Map(); for (const d of ts.getPreEmitDiagnostics(base).filter((d) => d.file && ours(d.file))) { const k = `${relative(exportDir, d.file.fileName)}|${d.file.getLineAndCharacterOfPosition(d.start).line}|${d.code}|${d.file.text.slice(d.start, d.start + d.length)}`; baseKeys.set(k, (baseKeys.get(k) ?? 0) + 1); }
  const TA = join(work, "TA");
  const live = new Set(props.filter((p) => Object.keys(p.types).length).map((p) => p.fn));
  const rejected = new Map(); let rounds = 0, lastNew = [], firstNew = [];
  for (;;) {
    rounds++;
    rmSync(TA, { recursive: true, force: true }); mkdirSync(TA);
    for (const e of readdirSync(exportDir)) if (e === "src") cpSync(join(exportDir, e), join(TA, e), { recursive: true }); else symlinkSync(join(exportDir, e), join(TA, e));
    const byFile = new Map(); for (const p of props) if (live.has(p.fn)) { if (!byFile.has(p.file)) byFile.set(p.file, []); byFile.get(p.file).push(p); }
    const spans = [];
    for (const [file, ps] of byFile) {
      let text = readFileSync(join(exportDir, file), "utf8");
      for (const p of [...ps].sort((x, y) => y.start - x.start)) {
        const doc = `/** ${Object.entries(p.types).map(([n, t]) => `@param {${t.replace(/\n/g, " ")}} ${n}`).join(" ")} */ `;
        text = text.slice(0, p.start) + doc + text.slice(p.start);
      }
      writeFileSync(join(TA, file), text);
    }
    const prog = program(TA);
    // map annotated fn spans in the new files (single-line insertions keep line numbers)
    for (const sf of prog.getSourceFiles().filter(ours)) { const visit = (n) => { if (isFn(n)) { const l = fnLabel(sf, n); if (l && live.has(l.fn)) spans.push({ file: sf.fileName, fn: l.fn, s: n.getStart(sf) - 400, e: n.end }); } ts.forEachChild(n, visit); }; visit(sf); }
    const seen = new Map(); const fresh = [];
    for (const d of ts.getPreEmitDiagnostics(prog).filter((d) => d.file && ours(d.file))) {
      const k = `${relative(TA, d.file.fileName)}|${d.file.getLineAndCharacterOfPosition(d.start).line}|${d.code}|${d.file.text.slice(d.start, d.start + d.length).replace(/^\/\*\*[^]*?\*\/ /, "")}`;
      seen.set(k, (seen.get(k) ?? 0) + 1); if (seen.get(k) > (baseKeys.get(k) ?? 0)) fresh.push(d);
    }
    if (rounds === 1) firstNew = fresh.map((d) => `${relative(TA, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} TS${d.code} [${d.file.text.slice(d.start, d.start + d.length).slice(0, 40)}] ${ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 120)}`);
    lastNew = fresh.map((d) => `${relative(TA, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 140)}`);
    console.log(`round ${rounds}: live=${live.size} new diagnostics=${fresh.length}`);
    if (fresh.length === 0 || rounds >= 6) break;
    for (const d of fresh) {
      const inner = spans.filter((s) => s.file === d.file.fileName && d.start >= s.s && d.start < s.e).sort((x, y) => (x.e - x.s) - (y.e - y.s))[0];
      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
      const named = [...d.file.text.slice(d.start, d.start + d.length).matchAll(/_fn(\d+)\b/g), ...(() => { const t = d.file.text; const eol = t.indexOf("\n", d.start + d.length); const rest = t.slice(d.start, eol < 0 ? t.length : eol + 200); return rest.matchAll(/(?:_fn|fn#)(\d+)\b/g); })()].map((m) => Number(m[1])).filter((fn) => live.has(fn));
      // an unattributed "Type '(a1: T, …) => R' is not assignable" names the annotated signature: match it
      const sig = /Type '\(([^)]*)\) =>/.exec(msg); const pairs = sig ? sig[1].split(/,\s*/).filter(Boolean).map((x) => x.split(/:\s*/)) : [];
      const bySig = pairs.length ? props.filter((p) => live.has(p.fn) && p.file === relative(TA, d.file.fileName) && p.params.length === pairs.length && pairs.every(([n, t]) => p.types[n] === t)).map((p) => p.fn) : [];
      const culprits = inner ? [inner.fn] : named.length ? named : bySig.length ? bySig : props.filter((p) => live.has(p.fn) && (p.file === relative(TA, d.file.fileName) || (p.name && msg.includes(p.name)))).map((p) => p.fn);
      for (const fn of culprits) { live.delete(fn); rejected.set(fn, `TS${d.code} ${msg.slice(0, 120)}`); }
    }
  }
  const positions = props.reduce((s, p) => s + p.params.length, 0);
  const proposed = props.reduce((s, p) => s + Object.keys(p.types).length, 0);
  const passed = props.filter((p) => live.has(p.fn)).reduce((s, p) => s + Object.keys(p.types).length, 0);
  const out = { fns: props.length, answered: props.filter((p) => p.answered).length, anyPositions: positions, proposedNonAny: proposed, staticPass: passed, rejectedPositions: proposed - passed, rejectedFns: [...rejected], rounds, firstNew, lastNew: lastNew.slice(0, 20), live: [...live] };
  writeFileSync(join(work, "gate.json"), JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ ...out, rejectedFns: out.rejectedFns.length, live: live.size }, null, 1));
}

if (phase === "truth") {
  // Ground truth: RN's own Flow-typed sources (node_modules/react-native/Libraries). A sampled function
  // is matched when exactly one annotated definition with that name and arity exists there.
  const exportDir = a1, work = a2; const props = proposals(work); const gate = JSON.parse(readFileSync(join(work, "gate.json"), "utf8")); const live = new Set(gate.live);
  const defs = new Map();
  const walk = (d) => { for (const e of readdirSync(d)) { const p = join(d, e); if (e === "__tests__" || e === "__flowtests__" || e === "__mocks__") continue; const st = statSync(p); if (st.isDirectory()) walk(p); else if (/\.js$/.test(e) && !/\.(ios|windows)\.js$/.test(e)) scan(p); } };
  const scan = (p) => {
    const t = readFileSync(p, "utf8"); if (!t.includes("@flow")) return;
    const re = /(?:function\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s+)?function\s*[\w$]*|^\s*(?:static\s+|async\s+)*([A-Za-z_$][\w$]*))\s*(?:<[^>()]*>)?\(/gm;
    for (const m of t.matchAll(re)) {
      const name = m[1] ?? m[2] ?? m[3]; if (["if", "for", "while", "switch", "catch", "return", "function"].includes(name)) continue;
      let i = m.index + m[0].length, depth = 1, s = i; while (i < t.length && depth > 0) { const c = t[i]; if ("([{<".includes(c)) depth++; else if (")]}>".includes(c) && !(c === ">" && t[i - 1] === "=")) depth--; i++; }
      const params = splitTop(t.slice(s, i - 1)); if (!params.some((x) => x.includes(":"))) continue;
      const after = t.slice(i, i + 200); if (!/^\s*(?::[^{]*)?\{/.test(after) && !/^\s*:\s*[^=]*=>/.test(after) && !/^\s*\{/.test(after)) { if (!/^\s*:/.test(after)) continue; }
      const types = params.map((x) => { const k = x.indexOf(":"); return k < 0 ? null : x.slice(k + 1).replace(/=.*$/, "").trim(); });
      if (!defs.has(name)) defs.set(name, []); defs.get(name).push({ file: relative(exportDir, p), types, optional: params.map((x) => /^\s*[\w$]+\s*\?\s*:/.test(x)) });
    }
  };
  walk(join(exportDir, "node_modules/react-native/Libraries"));
  const rows = []; let matchedFns = 0;
  for (const p of props) {
    if (!live.has(p.fn) || !p.name) continue;
    const cand = (defs.get(p.name) ?? []).filter((d) => d.types.length === p.params.length);
    if (cand.length !== 1) continue; matchedFns++;
    p.params.forEach((pn, i) => { const ai = p.types[pn]; if (!ai) return; const src = cand[0].types[i]; rows.push({ fn: p.fn, name: p.name, param: pn, ai, src, srcFile: cand[0].file, ...judge(ai, src) }); });
  }
  const measurable = rows.filter((r) => r.verdict !== "unmeasurable");
  const wrongSpec = measurable.filter((r) => r.verdict === "wrong").length; const wrongStrict = measurable.filter((r) => r.verdict !== "ok").length;
  const out = { flowDefs: defs.size, matchedFns, rows: rows.length, measurable: measurable.length, wrongSpec, wrongStrict, overNarrowOverlap: measurable.filter((r) => r.verdict === "narrow").length, M_spec: measurable.length ? +(100 * wrongSpec / measurable.length).toFixed(1) : null, M_strict: measurable.length ? +(100 * wrongStrict / measurable.length).toFixed(1) : null, detail: rows };
  writeFileSync(join(work, "truth.json"), JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ ...out, detail: undefined }, null, 1));
  for (const r of rows.filter((r) => r.verdict !== "ok")) console.log(`${r.verdict}\t${r.name}(${r.param})\tai=${r.ai}\tsrc=${r.src}\t${r.srcFile}`);
}

// ---- truth expansion (§12.7 follow-up): module-mapped Flow truth + Metro factory truth ----
function mapper(exportDir, depsTruth) {
  const mods = JSON.parse(readFileSync(depsTruth, "utf8")).modules; const R = new FlowResolver(exportDir); const fnCache = new Map(); const textCache = new Map();
  const text = (p) => { if (!textCache.has(p)) textCache.set(p, existsSync(p) ? readFileSync(p, "utf8") : null); return textCache.get(p); };
  // returns { fn: FlowFn } or { reason }
  const pairOf = (f) => {
    const m = /module_(\d+)\.js$/.exec(f.file); if (!m) return { reason: "no-module-id" };
    const src = mods[m[1]]?.source; if (!src || !src.startsWith("node_modules/")) return { reason: "no-source-path" };
    const sp = join(exportDir, src); const st = text(sp); if (st === null) return { reason: "source-missing" };
    if (!/@flow/.test(st)) return { reason: "source-not-flow" };
    const dec = text(join(exportDir, f.file)); const agree = nameAgreement(dec, st);
    if (agree === null || agree < 0.5) return { reason: agree === null ? "module-unverified" : "module-mismatch", src };
    if (!fnCache.has(sp)) fnCache.set(sp, flowFunctions(sp, st));
    const name = effectiveName(dec, f.start, f.name);
    const fn = pair(fnCache.get(sp), name, f.params.length); if (!fn) return { reason: "unpaired", src, name };
    return { fn, src, name, agree };
  };
  return { R, pairOf, text };
}
const FACTORY = ["object", "Function", "Function", "Function", "object", "object", "number[]"];

if (phase === "extend") {
  // extend <exportDir> <oldWork> <newWork> <deps-truth.json> [--max 300]: add vendored functions whose Flow truth is mappable
  const [exportDir, oldW, newW, depsTruth] = [a1, a2, process.argv[5], process.argv[6]]; const max = Number(process.argv[process.argv.indexOf("--max") + 1] || 300);
  const old = JSON.parse(readFileSync(join(oldW, "sample.json"), "utf8")); const have = new Set(old.map((f) => f.fn));
  const { R, pairOf } = mapper(exportDir, depsTruth);
  const pool = scanCandidates(exportDir).filter((f) => !f.app && !have.has(f.fn) && f.lines <= 80).filter((f) => { const p = pairOf(f); if (!p.fn) return false; return f.params.some((_, i) => { const k = R.kindsOf(p.fn, i); return k !== null && k.size > 0 && !k.has("TOP"); }); });
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const picks = pool.slice(0, max);
  mkdirSync(newW, { recursive: true });
  writeFileSync(join(newW, "sample.json"), JSON.stringify([...old, ...picks], null, 1));
  cpSync(join(oldW, "suggest.json"), join(newW, "suggest.json"));
  writeFileSync(join(newW, "meta.json"), JSON.stringify({ exportDir, extendedFrom: oldW, oldCount: old.length, mappablePool: pool.length, picked: picks.length }));
  console.log(`mappable pool=${pool.length} picked=${picks.length} positions=${picks.reduce((s, f) => s + f.params.length, 0)} -> suggest with --from ${old.length}`);
}

if (phase === "truth2") {
  // truth2 <exportDir> <work> <deps-truth.json>: M over static-pass positions, Flow truth via module mapping + factory truth
  const exportDir = a1, work = a2; const props = proposals(work); const live = new Set(JSON.parse(readFileSync(join(work, "gate.json"), "utf8")).live);
  const { R, pairOf, text } = mapper(exportDir, process.argv[5]); const reasons = {}; const rows = []; const oldN = JSON.parse(readFileSync(join(work, "meta.json"), "utf8")).oldCount ?? props.length;
  props.forEach((p, idx) => {
    const origin = idx < oldN ? "orig" : "ext";
    if (!Object.keys(p.types).length) { reasons.noProposal = (reasons.noProposal ?? 0) + 1; return; }
    if (!live.has(p.fn)) { reasons.gateRejected = (reasons.gateRejected ?? 0) + 1; return; }
    if (p.params.length === 7 && new RegExp(`__hbc\\.define\\(_fn${p.fn},`).test(text(join(exportDir, p.file)))) {
      p.params.forEach((pn, i) => { const ai = p.types[pn]; if (ai) rows.push({ source: "factory", origin, fn: p.fn, name: p.name, param: pn, ai, src: FACTORY[i], ...judge(ai, FACTORY[i]) }); });
      return;
    }
    const pr = pairOf(p); if (!pr.fn) { reasons[pr.reason] = (reasons[pr.reason] ?? 0) + 1; return; }
    p.params.forEach((pn, i) => { const ai = p.types[pn]; if (ai) rows.push({ source: "flow", origin, fn: p.fn, name: pr.name, param: pn, i, ai, ...truthFor(R, pr.fn, i, ai), srcFile: pr.src, srcDecl: pr.fn.types[i] ? readFileSync(join(exportDir, pr.src), "utf8").slice(pr.fn.types[i].start, pr.fn.types[i].end) : null }); });
  });
  const summarize = (rs) => { const m = rs.filter((r) => r.verdict !== "unmeasurable"); const conc = m.filter((r) => r.src !== "mixed"); const w = (xs) => xs.filter((r) => r.verdict === "wrong").length; const nw = (xs) => xs.filter((r) => r.verdict !== "ok").length;
    return { rows: rs.length, measurable: m.length, concrete: conc.length, ok: m.filter((r) => r.verdict === "ok").length, narrow: m.filter((r) => r.verdict === "narrow").length, wrong: w(m), M_spec_concrete: conc.length ? +(100 * w(conc) / conc.length).toFixed(2) : null, U95_spec_concrete: conc.length ? +(100 * cpUpper(w(conc), conc.length)).toFixed(2) : null, M_strict_concrete: conc.length ? +(100 * nw(conc) / conc.length).toFixed(2) : null, U95_strict_concrete: conc.length ? +(100 * cpUpper(nw(conc), conc.length)).toFixed(2) : null, U95_spec_all: m.length ? +(100 * cpUpper(w(m), m.length)).toFixed(2) : null }; };
  const out = { funnel: reasons, all: summarize(rows), flow: summarize(rows.filter((r) => r.source === "flow")), factory: summarize(rows.filter((r) => r.source === "factory")), orig: summarize(rows.filter((r) => r.origin === "orig")), ext: summarize(rows.filter((r) => r.origin === "ext")), detail: rows };
  writeFileSync(join(work, "truth2.json"), JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ ...out, detail: undefined }, null, 1));
  for (const r of rows.filter((r) => r.verdict === "wrong" || r.verdict === "narrow")) console.log(`${r.verdict}\t${r.origin}\tfn#${r.fn} ${r.name}(${r.param})\tai=${r.ai}\tsrc=${r.src}\tdecl=${r.srcDecl ?? ""}\t${r.srcFile ?? ""}`);
}

export function splitTop(s) { const out = []; let d = 0, cur = ""; for (let i = 0; i < s.length; i++) { const c = s[i]; if ("([{<".includes(c)) d++; else if (")]}>".includes(c) && !(c === ">" && s[i - 1] === "=")) d--; if (c === "," && d === 0) { out.push(cur.trim()); cur = ""; } else cur += c; } if (cur.trim()) out.push(cur.trim()); return out.filter((x) => !/^\/\//.test(x)); }
