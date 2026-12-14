#!/usr/bin/env node
// @ts-nocheck -- throwaway experiment script (spec 37 §6.2 E2 step 4/6); run by node type stripping
//
//   node tools/types/measure.ts <exportDir> [--strict] [--json out.json]
//
// Runs checkJs over <exportDir>/tsconfig.json through the TypeScript API and prints:
//   C   typed bindings / all bindings (declarations + parameters under src/),
//       overall and for bindings whose type comes from a node_modules .d.ts or
//       whose initializer is a bare-package require (the "substituted" slice);
//   diagnostics by code and by spec 37 §5.2 class (tools/types/classify.ts);
//   D candidates with file / line / enclosing `// fn#N` marker;
//   rank-3 headroom: `any` bindings with a def whose RHS has a §1c result type
//   (AST proxy for the opcode: arithmetic, string concat, typeof, comparison,
//   !, literals, regex, array literal).
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { classify, writtenAsProperty } from "./classify.ts";

const dir = process.argv[2];
const strict = process.argv.includes("--strict");
const jsonOut = process.argv.includes("--json") ? process.argv[process.argv.indexOf("--json") + 1] : null;
const cfgPath = join(dir, "tsconfig.json");
const cfg = ts.parseJsonConfigFileContent(ts.readConfigFile(cfgPath, ts.sys.readFile).config, ts.sys, dir);
const options = { ...cfg.options, strict, noEmit: true };
const t0 = Date.now();
const prog = ts.createProgram(cfg.fileNames, options);
const checker = prog.getTypeChecker();
const ours = (sf) => !sf.isDeclarationFile && !sf.fileName.includes("/node_modules/") && /\/src\//.test(sf.fileName);
const files = prog.getSourceFiles().filter(ours);
const syntactic = new Set();
for (const sf of files) for (const d of prog.getSyntacticDiagnostics(sf)) syntactic.add(`${sf.fileName}:${d.start}:${d.code}`);
const diags = ts.getPreEmitDiagnostics(prog).filter((d) => d.file && ours(d.file));
const tMs = Date.now() - t0;

let lines = 0;
for (const sf of files) lines += sf.text.split("\n").filter((l) => l.trim() !== "").length;
const fnAt = (sf, pos) => { const m = [...sf.text.slice(0, pos).matchAll(/\/\/ fn#(\d+)/g)].pop(); return m ? Number(m[1]) : null; };
const helperAt = (sf, pos) => { const before = sf.text.slice(Math.max(0, pos - 4000), pos); return /function __hbc_\w*\([^)]*\)\s*\{[^}]*$/.test(before); };
const rows = diags.map((d) => {
  const sf = d.file; const span = sf.text.slice(d.start, d.start + d.length);
  const cls = classify({ code: d.code, spanText: span, inSource: false, inHelper: helperAt(sf, d.start),
    relatedInLib: (d.relatedInformation ?? []).some((r) => /node_modules\/(?!typescript\/lib\/).*\.d\.ts$/.test(r.file?.fileName ?? "")),
    syntactic: syntactic.has(`${sf.fileName}:${d.start}:${d.code}`), nameWrittenAsProperty: writtenAsProperty(sf.text, span) });
  return { file: relative(dir, sf.fileName), line: sf.getLineAndCharacterOfPosition(d.start).line + 1, fn: fnAt(sf, d.start), code: d.code, cls, span: span.slice(0, 80), msg: ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 200) };
});

const isUntyped = (t) => (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
const fromLib = (t) => { const s = t.aliasSymbol ?? t.getSymbol(); return (s?.declarations ?? []).some((x) => /\/node_modules\/(?!typescript\/lib\/)/.test(x.getSourceFile().fileName)); };
const FACT_OPS = new Set([ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken]);
const hasFact = (e) => {
  if (!e) return false;
  e = ts.skipPartiallyEmittedExpressions(e);
  if (ts.isParenthesizedExpression(e)) return hasFact(e.expression);
  if (ts.isNumericLiteral(e) || ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e) || ts.isRegularExpressionLiteral(e) || ts.isArrayLiteralExpression(e) || ts.isBigIntLiteral(e)) return true;
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || ts.isTypeOfExpression(e)) return true;
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (ts.isBinaryExpression(e)) {
    if (FACT_OPS.has(e.operatorToken.kind)) return true;
    if (e.operatorToken.kind === ts.SyntaxKind.PlusToken) return [e.left, e.right].some((x) => ts.isStringLiteral(x) || ts.isTemplateExpression(x) || ts.isNoSubstitutionTemplateLiteral(x));
  }
  return false;
};
const bindings = new Map(); // symbol -> {typed, lib, sub, factDef}
const note = (nameNode, init) => {
  const sym = checker.getSymbolAtLocation(nameNode); if (!sym) return;
  let b = bindings.get(sym);
  if (!b) {
    const t = checker.getTypeAtLocation(nameNode);
    b = { typed: !isUntyped(t), lib: fromLib(t), sub: false, factDef: false };
    bindings.set(sym, b);
  }
  if (init && ts.isCallExpression(init) && init.expression.getText() === "require" && init.arguments[0] && ts.isStringLiteral(init.arguments[0]) && !init.arguments[0].text.startsWith(".")) b.sub = true;
  if (hasFact(init)) b.factDef = true;
};
for (const sf of files) {
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) note(n.name, n.initializer);
    else if (ts.isParameter(n) && ts.isIdentifier(n.name)) note(n.name, null);
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
      const sym = checker.getSymbolAtLocation(n.left); const b = sym && bindings.get(sym); if (b && hasFact(n.right)) b.factDef = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
const all = [...bindings.values()];
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) : "n/a");
const typed = all.filter((b) => b.typed).length;
const libSlice = all.filter((b) => b.lib || b.sub);
const headroom = all.filter((b) => !b.typed && b.factDef).length;
const byCode = {}; const byClass = {};
for (const r of rows) { byCode[r.code] = (byCode[r.code] ?? 0) + 1; byClass[r.cls] = (byClass[r.cls] ?? 0) + 1; }
const gas = rows.filter((r) => r.cls !== "D" && r.cls !== "L").length;
const D = rows.filter((r) => r.cls === "D");
const clusters = new Map();
for (const r of D) { const k = `TSC:${r.code}:${r.span.replace(/\d+/g, "N")}`; clusters.set(k, (clusters.get(k) ?? 0) + 1); }
const summary = { strict, files: files.length, lines, checkMs: tMs, errors: rows.length, byClass, byCode, gasPerKloc: +(gas * 1000 / lines).toFixed(2),
  bindings: all.length, typed, C: pct(typed, all.length), libSlice: libSlice.length, libSliceTyped: libSlice.filter((b) => b.typed).length,
  CLib: pct(libSlice.filter((b) => b.typed).length, libSlice.length), headroomBindings: headroom, headroomPoints: pct(headroom, all.length),
  dCandidates: D.length, dClusters: clusters.size };
console.log(JSON.stringify(summary, null, 1));
for (const [k, n] of [...clusters].sort((a, b) => b[1] - a[1])) console.log(`cluster ${n}\t${k}`);
for (const r of D.slice(0, 60)) console.log(`D ${r.file}:${r.line} fn#${r.fn} TS${r.code} [${r.span}] ${r.msg}`);
if (jsonOut) (await import("node:fs")).writeFileSync(jsonOut, JSON.stringify({ summary, rows }, null, 1));
