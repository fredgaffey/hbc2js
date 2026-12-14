#!/usr/bin/env node
// @ts-nocheck -- throwaway experiment driver (spec 37 §6.1 E1); run by node type stripping
//
//   node tools/types/e1-constructs.ts --out <dir> [--versions v96,v99]
//
// Decompiles every tests/fixtures/constructs/*/<ver>.hbc at the default ladder,
// runs checkJs (non-strict, moduleDetection=force, a host shim) over the outputs
// and over each fixture's source.js (differential calibration), classifies each
// diagnostic with classify.ts and writes <out>/e1.json plus a text summary.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { decompile } from "../../src/decompile.ts";
import { classify, writtenAsProperty } from "./classify.ts";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const out = opt("--out");
const versions = opt("--versions", "v96,v99").split(",");
const root = new URL("../../tests/fixtures/constructs/", import.meta.url).pathname;
const SHIM = `declare function print(...a: any[]): void;\ndeclare var HermesInternal: any;\ndeclare var __DEV__: boolean;\n`;

function check(dir, files, strict) {
  const shim = join(dir, "host.d.ts");
  writeFileSync(shim, SHIM);
  const prog = ts.createProgram([...files, shim], {
    allowJs: true, checkJs: true, noEmit: true, strict, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022, moduleDetection: ts.ModuleDetectionKind.Force,
    lib: ["lib.es2022.d.ts"], types: [],
  });
  for (const sf of prog.getSourceFiles()) syntacticOf.set(sf, new Set(prog.getSyntacticDiagnostics(sf).map((d) => `${d.start}:${d.code}`)));
  return ts.getPreEmitDiagnostics(prog).filter((d) => d.file && files.includes(d.file.fileName));
}
const syntacticOf = new WeakMap();
function isSyntactic(d) { return syntacticOf.get(d.file)?.has(`${d.start}:${d.code}`) ?? false; }
function enclosingHelper(sf, pos) {
  let hit = false;
  const visit = (n) => {
    if (pos < n.pos || pos >= n.end) return;
    if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name && /^__hbc_/.test(n.name.getText(sf))) hit = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hit;
}
const fixtures = readdirSync(root).filter((f) => existsSync(join(root, f, "source.js"))).sort();
mkdirSync(join(out, "src"), { recursive: true });
const srcFiles = fixtures.map((f) => { const p = join(out, "src", `${f}.js`); writeFileSync(p, readFileSync(join(root, f, "source.js"))); return p; });
const srcCodes = new Map();
for (const d of check(join(out, "src"), srcFiles, false)) {
  const f = d.file.fileName.split("/").pop().replace(/\.js$/, "");
  if (!srcCodes.has(f)) srcCodes.set(f, new Set());
  srcCodes.get(f).add(d.code);
}
const result = { versions: {}, sourceErrors: [...srcCodes].map(([f, s]) => [f, [...s]]) };
for (const v of versions) {
  const dir = join(out, v); mkdirSync(dir, { recursive: true });
  const files = []; const failed = []; let lines = 0;
  const t0 = Date.now();
  for (const f of fixtures) {
    const hbc = join(root, f, `${v}.hbc`);
    if (!existsSync(hbc)) continue;
    try {
      const code = decompile(new Uint8Array(readFileSync(hbc))).code;
      const p = join(dir, `${f}.js`); writeFileSync(p, code); files.push(p);
      lines += code.split("\n").filter((l) => l.trim() !== "").length;
    } catch (e) { failed.push([f, String(e?.code ?? e?.message ?? e).slice(0, 120)]); }
  }
  const tDec = Date.now() - t0;
  const rows = [];
  const diags = check(dir, files, false);
  for (const d of diags) {
    const sf = d.file; const f = sf.fileName.split("/").pop().replace(/\.js$/, "");
    const spanText = sf.text.slice(d.start, d.start + d.length);
    const line = sf.getLineAndCharacterOfPosition(d.start).line + 1;
    const cls = classify({ code: d.code, spanText, inSource: srcCodes.get(f)?.has(d.code) ?? false,
      inHelper: enclosingHelper(sf, d.start), relatedInLib: (d.relatedInformation ?? []).some((r) => /node_modules\/(?!typescript\/lib\/).*\.d\.ts$/.test(r.file?.fileName ?? "")),
      syntactic: isSyntactic(d), nameWrittenAsProperty: writtenAsProperty(sf.text, spanText) });
    rows.push({ fixture: f, line, code: d.code, cls, span: spanText.slice(0, 80), msg: ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 160) });
  }
  const strictCount = check(dir, files, true).length;
  const byClass = {}; const byCode = {};
  for (const r of rows) { byClass[r.cls] = (byClass[r.cls] ?? 0) + 1; byCode[r.code] = (byCode[r.code] ?? 0) + 1; }
  result.versions[v] = { fixtures: files.length, failed, lines, decompileMs: tDec, errors: rows.length, strictErrors: strictCount, byClass, byCode, rows };
}
writeFileSync(join(out, "e1.json"), JSON.stringify(result, null, 1));
for (const [v, r] of Object.entries(result.versions)) {
  const gas = rows => rows.filter((x) => x.cls !== "D" && x.cls !== "L").length;
  console.log(`${v}: fixtures=${r.fixtures} failed=${r.failed.length} lines=${r.lines} errors=${r.errors} strict=${r.strictErrors} G+A+S/kloc=${(gas(r.rows) * 1000 / r.lines).toFixed(2)}`);
  console.log(`  byClass ${JSON.stringify(r.byClass)}`);
  console.log(`  byCode ${JSON.stringify(r.byCode)}`);
  for (const x of r.rows.filter((x) => x.cls === "D")) console.log(`  D ${x.fixture}:${x.line} TS${x.code} [${x.span}] ${x.msg}`);
}
console.log(`source.js fixtures with errors: ${result.sourceErrors.length}`);
