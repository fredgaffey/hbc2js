// Statement-shape module (architecture review 2026-12-13, candidate 1):
// unit tests for src/emit/stmt-shape.ts and the sentinel that every canonical
// walker in src/passes/ast.ts reaches every child list and head of every
// statement kind, plus a ratchet on private child-list copies elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { classify as classifyLate } from "../../../src/passes/label-clean-late/match.ts";
import { childLists, childSlots, labelUses, mapChildLists, mapStmts, spliceList, stmtLists, walk } from "../../../src/passes/ast.ts";
import { mapParts } from "../../../src/emit/stmt-shape.ts";
import { escapingBareBreaks } from "../../../src/passes/switch-chain/match.ts";

let n = 0;
const ms = (): Stmt => ({ k: "comment", text: `M${n++}` });
const mx = (): Expr => ({ k: "ident", name: `X${n++}` });
const L = (): readonly Stmt[] => [ms()];

/** One sample per statement kind, every child list and head holding a marker.
 *  Keyed by Stmt["k"]: a new statement kind fails typecheck here. */
type Of<K extends Stmt["k"]> = Stmt extends infer T ? (T extends { readonly k: infer KK } ? (K extends KK ? T : never) : never) : never;
const SAMPLES: { readonly [K in Stmt["k"]]: Of<K> } = {
  expr: { k: "expr", expr: mx() },
  decl: { k: "decl", kind: "let", names: ["a"] },
  init: { k: "init", kind: "let", name: "a", value: mx() },
  if: { k: "if", test: mx(), then: L(), else: L() },
  while: { k: "while", label: "W", test: mx(), body: L() },
  "do-while": { k: "do-while", label: null, test: mx(), body: L() },
  for: { k: "for", label: null, init: mx(), test: mx(), update: mx(), body: L() },
  "for-in": { k: "for-in", label: null, decl: "const", left: mx(), right: mx(), body: L() },
  "for-of": { k: "for-of", label: null, decl: "const", left: mx(), right: mx(), body: L() },
  labeled: { k: "labeled", label: "B", body: L() },
  break: { k: "break", label: null },
  continue: { k: "continue", label: null },
  return: { k: "return", arg: mx() },
  throw: { k: "throw", arg: mx() },
  try: { k: "try", block: L(), param: "e", handler: L(), finalizer: L() },
  switch: { k: "switch", disc: mx(), cases: [{ test: mx(), body: L() }, { test: null, body: L() }] },
  func: { k: "func", name: "f", params: [], body: L() },
  classdecl: { k: "classdecl", name: "C", value: mx() },
  directive: { k: "directive", text: "use strict" },
  iife: { k: "iife", body: L() },
  comment: { k: "comment", text: "plain" },
  raw: { k: "raw", text: "raw" },
};
const ALL: readonly Stmt[] = Object.values(SAMPLES);

const stmtMarkers = (pred: (s: Stmt) => boolean = () => true): Set<string> => {
  const out = new Set<string>();
  walk(ALL, { stmt: (s) => { if (s.k === "comment" && s.text.startsWith("M") && pred(s)) out.add(s.text); } });
  return out;
};
const inFunc = new Set((SAMPLES.func.body as Stmt[]).map((s) => (s as { text: string }).text));
const allStmt = (): Set<string> => new Set(Array.from({ length: n }, (_, i) => `M${i}`).filter((m) => [...stmtMarkersRaw()].includes(m)));
const stmtMarkersRaw = (): Set<string> => {
  const out = new Set<string>();
  const add = (l: readonly Stmt[]): void => l.forEach((s) => { if (s.k === "comment" && s.text.startsWith("M")) out.add(s.text); });
  for (const s of ALL) {
    if ("then" in s) { add(s.then); add(s.else); }
    if ("body" in s) add(s.body);
    if (s.k === "try") { add(s.block); add(s.handler); add(s.finalizer ?? []); }
    if (s.k === "switch") s.cases.forEach((c) => add(c.body));
  }
  return out;
};
const exprMarkers = (): string[] => Array.from({ length: n }, (_, i) => `X${i}`).filter((x) => JSON.stringify(ALL).includes(`"${x}"`));

test("stmt-shape sentinel: walk reaches every child list and head of every kind", () => {
  const seenS = stmtMarkers();
  assert.deepEqual([...seenS].sort(), [...allStmt()].sort());
  const seenX = new Set<string>();
  walk(ALL, { expr: (e) => { if (e.k === "ident") seenX.add(e.name); } });
  for (const x of exprMarkers()) assert.ok(seenX.has(x), `walk missed head ${x}`);
});

test("stmt-shape sentinel: childLists / stmtLists reach every same-frame list (func excluded)", () => {
  const want = [...allStmt()].filter((m) => !inFunc.has(m)).sort();
  const frame = (l: readonly Stmt[]): Stmt[] => l.flatMap((s) => [s, ...childLists(s).flatMap(frame)]);
  const viaFrame = frame(ALL).flatMap((s) => (s.k === "comment" && s.text.startsWith("M") ? [s.text] : []));
  assert.deepEqual([...viaFrame].sort(), want);
  const viaLists = stmtLists(ALL).flatMap((l) => l.flatMap((s) => (s.k === "comment" && s.text.startsWith("M") ? [s.text] : [])));
  assert.deepEqual([...viaLists].sort(), want);
  for (const s of ALL) for (const l of childLists(s)) assert.ok(stmtLists(ALL).includes(l), `stmtLists missed a ${s.k} list`);
  assert.deepEqual(childLists(SAMPLES.func), []);
});

test("stmt-shape sentinel: mapStmts rewrites every list and head; spliceList reaches every same-frame list", () => {
  const out = mapStmts(ALL, (s) => (s.k === "comment" && s.text.startsWith("M") ? { ...s, text: s.text + "!" } : s), (e) => (e.k === "ident" && e.name.startsWith("X") ? { ...e, name: e.name + "!" } : e));
  const seenS = new Set<string>();
  const seenX = new Set<string>();
  walk(out, { stmt: (s) => { if (s.k === "comment") seenS.add(s.text); }, expr: (e) => { if (e.k === "ident") seenX.add(e.name); } });
  for (const m of allStmt()) assert.ok(seenS.has(m + "!"), `mapStmts missed ${m}`);
  for (const x of exprMarkers()) assert.ok(seenX.has(x + "!"), `mapStmts missed head ${x}`);
  assert.equal(mapStmts(ALL, (s) => s), ALL, "identity when nothing changes");
  for (const s of ALL) for (const l of childLists(s)) {
    const repl: readonly Stmt[] = [{ k: "comment", text: "SPLICED" }];
    const r = spliceList(ALL, l, repl);
    assert.notEqual(r, ALL);
    assert.ok(stmtLists(r).includes(repl), `spliceList missed a ${s.k} list`);
  }
});

test("stmt-shape: mapChildLists / mapParts preserve identity and never add a finalizer", () => {
  for (const s of ALL) {
    assert.equal(mapChildLists(s, (l) => l), s);
    assert.equal(mapParts(s, (e) => e, (l) => l), s);
  }
  const t: Stmt = { k: "try", block: L(), param: null, handler: L() };
  const r = mapChildLists(t, (l) => [...l]);
  assert.notEqual(r, t);
  assert.ok(!("finalizer" in r));
  assert.deepEqual(childSlots(t).map((x) => x.field), ["block", "handler"]);
});

test("stmt-shape: slot metadata", () => {
  const meta = (s: Stmt): string => childSlots(s).map((x) => `${x.field}${x.index}:${x.breaks ? "b" : ""}${x.continues ? "c" : ""}${x.label ?? ""}${x.newFunction ? "F" : ""}`).join(",");
  assert.equal(meta(SAMPLES.while), "body0:bcW");
  assert.equal(meta(SAMPLES.labeled), "body0:B");
  assert.equal(meta(SAMPLES.switch), "case0:b,case1:b");
  assert.equal(meta(SAMPLES.iife), "body0:F");
  assert.equal(meta(SAMPLES.try), "block0:,handler0:,finalizer0:");
  assert.equal(childSlots(SAMPLES.switch)[1]!.caseTest, null);
});

test("stmt-shape: labelUses and escapingBareBreaks", () => {
  const brk = (label: string | null): Stmt => ({ k: "break", label });
  const body: readonly Stmt[] = [
    brk("A"), brk(null),
    { k: "if", test: mx(), then: [brk("A"), { k: "continue", label: "A" }], else: [brk(null)] },
    { k: "while", label: null, body: [brk(null), brk("A")] },
    { k: "switch", disc: mx(), cases: [{ test: null, body: [brk(null)] }] },
    { k: "func", name: "g", params: [], body: [brk("A"), brk(null)] },
  ];
  assert.deepEqual(labelUses(body, "A"), { breaks: 3, continues: 1 });
  assert.equal(escapingBareBreaks(body), 2);
});

// critique-stmtshape-1213 item 1: an `iife` body is a new function, so the
// tier-3 queries stop there (as value-join's and switch-chain's pre-module
// copies did); label-clean-late keeps its old crossing walk as a shim.
test("stmt-shape: labelUses and escapingBareBreaks stop at an iife body (critique-stmtshape-1213)", () => {
  const brk = (label: string | null): Stmt => ({ k: "break", label });
  const body: readonly Stmt[] = [brk("A"), { k: "iife", body: [brk("A"), { k: "continue", label: "A" }, brk(null)] }];
  assert.deepEqual(labelUses(body, "A"), { breaks: 1, continues: 0 });
  assert.equal(escapingBareBreaks(body), 0);
  const lab: Stmt = { k: "labeled", label: "A", body: [{ k: "iife", body: [brk("A")] }] };
  assert.equal(classifyLate(lab), null, "label-clean-late still counts the use inside the iife (its pre-module rule), so keeps the label");
});

// critique-stmtshape-1213 item 3: no other module exports stmt-shape's names
// with a different signature (restructure's adapters are segLists/mapSegLists).
test("stmt-shape: childLists / mapChildLists have no namesakes (critique-stmtshape-1213)", async () => {
  for (const m of ["../../../src/passes/restructure.ts", "../../../src/passes/tree.ts"]) {
    const mod = (await import(m)) as Record<string, unknown>;
    assert.equal("childLists" in mod, false, `${m} exports a childLists namesake`);
    assert.equal("mapChildLists" in mod, false, `${m} exports a mapChildLists namesake`);
  }
});

// Ratchet: files outside stmt-shape.ts that still enumerate child statement
// lists by hand. Four signatures, any one marks a private copy (loop-only
// `case "while": ... return [s.body]` arms, sequential `visit(s.then);
// visit(s.else);` calls, forEach / destructured / indexed case loops and the
// reversed or destructured literals are covered too, F5 of the pre-landing review):
//   1. case bodies projected or visited one by one (`cases.map(c => c.body)`,
//      with or without parens / a second param / a `{ list: c.body }` wrapper;
//      `for (const c of s.cases) f(c.body)` / `kids.push(c.body)`);
//   2. an array literal of an `if`'s lists (`[s.then, s.else]`);
//   3. an array literal of a `try`'s lists (`[s.block, s.handler, ...]`).
// The list may only shrink: migrate a file, then delete its entry.
const COPY = new RegExp(
  [
    String.raw`\.cases\.(?:map|flatMap|forEach)\(\s*\(?(\w+)(?:,\s*\w+)?\)?\s*=>\s*(?:\{\s*return\s+)?(?:\(?\{[^\n]*list:\s*)?\1\.body\s*[;)},]`,
    String.raw`\.cases\.(?:map|flatMap|forEach)\(\s*\(?\{\s*body\s*\}\)?\s*=>\s*(?:\{\s*return\s+)?body\b`,
    String.raw`\.cases\.(?:map|flatMap|forEach)\(\s*\(?(\w+)(?:,\s*\w+)?\)?\s*=>\s*(?:\{[^\n]*?)?\b\w+\(\s*\2\.body\b`,
    String.raw`for \(const (\w+) of [\w.]+\.cases\)\s*\{?\s*[\w.]+\((?:\.\.\.)?\3\.body\s*[,)]`,
    String.raw`for \(let \w+[^\n]*\.cases\.length[^\n]*\.cases\[\w+\]!?\.body\b`,
    String.raw`\[\s*(?:\.\.\.)?(\w+)\.(?:then\s*,\s*(?:\.\.\.)?\4\.else|else\s*,\s*(?:\.\.\.)?\4\.then)\s*\]`,
    String.raw`\b(\w+)\(\s*(\w+)\.then\s*\)\s*;?\s*\5\(\s*\6\.else\s*\)`,
    String.raw`\[\s*(?:\.\.\.)?(\w+)\.block\s*,\s*(?:\.\.\.)?\7\.handler\b`,
    String.raw`\b(\w+)\(\s*(\w+)\.block\s*\)\s*;?\s*\8\(\s*\9\.handler\s*\)`,
    String.raw`\[\s*block\s*,\s*handler\b`,
    String.raw`case "(?:while|do-while|for|for-in|for-of|labeled)":\s*(?:case "[\w-]+":\s*)*return \[\w+\.body\]`,
  ].join("|"),
);
const ALLOW = new Set<string>([
  "src/emit/function.ts",
  "src/emit/index.ts",
  "src/passes/class-recover/match.ts", // known false positive of the sequential-call signature: visits a `cond` EXPRESSION's then/else
  "src/passes/default-params/match.ts", // known false positive (cond expression), as class-recover
  "src/passes/destructure/check.ts",
  "src/passes/expr-rebuild/match.ts", // `cases.map((c) => scanFrom(c.body, ...))`, missed before the F5 signatures
  "src/passes/expr-rebuild/check.ts", // found by the item-5 signatures (critique-stmtshape-1213)
  "src/passes/label-clean-late/check.ts", // ditto
  "src/passes/switch-chain/check.ts", // ditto: flow analysis keeps its own per-kind lists
  "src/passes/destructure/array-stages.ts", // onlyWritesOne's private walk (moved verbatim from destructure/match.ts, slice M2)
  "src/passes/destructure/array-rest.ts", // pcStoresInert's private walk (moved verbatim from destructure/match.ts, slice M3)
  "src/passes/destructure/array-flow.ts", // nextFnAliases' private walk (moved verbatim from destructure/match.ts, slice M3)
  "src/passes/destructure/array-elements.ts", // threadingIntact's private flat (moved verbatim from destructure/match.ts, slice M3)
  "src/passes/global-access/match.ts",
  "src/passes/inline-new/match.ts",
  "src/passes/jsx-recover/match.ts",
  "src/passes/optional-chain/match.ts",
  "src/passes/private-fields/methods.ts",
  "src/passes/reg-split/check.ts",
  "src/passes/reg-split/match.ts",
  "src/passes/scoped-check.ts",
  "src/passes/spread-rest/match.ts",
  "src/passes/try-clean/analysis.ts",
  "src/passes/var-naming/frame.ts", // sequential `visitStmts(s.then); visitStmts(s.else)`, missed before the F5 signatures
  "src/structure/ir.ts",
  "src/passes/ast-effects.ts", // (moved from ast.ts in A4) expression-aware walkers, not yet on the table (re-added in the livefix merge)
  "src/passes/ast-frame.ts", // walkFrame (moved verbatim from ast.ts, split slice A3), not yet on the table
  "src/passes/ast-defuse.ts", // exceptionLiveRegisters (moved verbatim from ast.ts, then ast-walk.ts), not yet on the table
  "src/passes/ast-sites.ts", // leavesEarly (moved verbatim from ast.ts, then ast-walk.ts), not yet on the table
  "src/passes/ast-walk.ts", // walk's hand-written `if` arm (moved verbatim from ast.ts; the old entry covered all three files' code), not yet on the table
]);

// critique-stmtshape-1213 item 5: other spellings of a private copy are caught
// too, and switch-specific case logic is not.
test("stmt-shape ratchet: the copy signatures (critique-stmtshape-1213)", () => {
  const copies = [
    "return s.cases.map(c => c.body);",
    "return s.cases.map((c) => c.body);",
    "case \"switch\": for (const c of s.cases) kids.push(c.body); break;",
    "for (const c of s.cases) visit(c.body);",
    "for (const c of x.cases) go(c.body, loops, breakables + 1);",
    "case \"if\": return [s.then, s.else];",
    "case \"try\": return [s.block, s.handler, ...(s.finalizer ? [s.finalizer] : [])];",
    "return s.cases.flatMap((x, i) => ({ seg: i, list: x.body }));",
    // F5 (pre-landing review): the spellings the first signatures missed
    "visit(s.then); visit(s.else);",
    "walk(s.block);\n    walk(s.handler);",
    "for (const c of s.cases) { visit(c.body); }",
    "s.cases.forEach((c) => visit(c.body));",
    "return s.cases.map(({ body }) => body);",
    "return s.cases.map((c) => { return c.body; });",
    "for (let i = 0; i < s.cases.length; i++) visit(s.cases[i].body);",
    "return [s.else, s.then];",
    "const { block, handler } = s; return [block, handler];",
    "case \"while\": case \"for\": return [s.body];",
  ];
  for (const c of copies) assert.ok(COPY.test(c), `not caught: ${c}`);
  const benign = [
    "if (!sw.cases.some((c) => c.test === null)) return list;",
    "return { ...s, cases: s.cases.map((c) => ({ test: c.test, body: [] })) };",
    "const cs = nx.cases.map((c) => ({ test: c.test, body: [...pre, ...c.body] }));",
    "visit(s.then); emit(s.test);",
    "visit(s.block); count(s.param);",
    "s.cases.forEach((c) => emitCase(c.test));",
    "return s.cases.map(({ test }) => test);",
    "for (let i = 0; i < s.cases.length; i++) emit(s.cases[i].test);",
    "return [s.then, s.test];",
    "const { block, param } = s; return [block, param];",
    "case \"while\": return emitWhile(s.body);",
  ];
  for (const b of benign) assert.ok(!COPY.test(b), `false positive: ${b}`);
});

test("stmt-shape ratchet: private child-list copies can only shrink", () => {
  const root = join(import.meta.dirname, "../../..");
  const found = new Set<string>();
  const scan = (dir: string): void => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) scan(p);
      else if (f.endsWith(".ts") && COPY.test(readFileSync(p, "utf8"))) found.add(relative(root, p).split("\\").join("/"));
    }
  };
  scan(join(root, "src"));
  for (const f of found) assert.ok(ALLOW.has(f), `${f}: a new private child-list copy; use src/emit/stmt-shape.ts`);
  for (const f of ALLOW) assert.ok(found.has(f), `${f} no longer has a copy: delete it from ALLOW (the ratchet only shrinks)`);
});
