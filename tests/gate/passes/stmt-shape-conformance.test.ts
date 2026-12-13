// Conformance: `walk` and `mapStmts` (src/passes/ast.ts) keep hand-written
// per-kind switches for speed (design/stmtshape-perf.md option C); the
// stmt-shape table (src/emit/stmt-shape.ts) is the specification. This test
// locks the two together over exhaustive samples, every optional-slot variant
// included. A new statement kind fails typecheck here (SAMPLES) and in the
// switches (assertNever).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { mapStmts, walk } from "../../../src/passes/ast.ts";
import { eachPart, mapParts } from "../../../src/emit/stmt-shape.ts";

let n = 0;
const mx = (): Expr => ({ k: "ident", name: `X${n++}` });
const L = (): readonly Stmt[] => [{ k: "comment", text: `M${n++}` }];

const SAMPLES: { readonly [K in Stmt["k"]]: readonly Stmt[] } = {
  expr: [{ k: "expr", expr: mx() }],
  decl: [{ k: "decl", kind: "let", names: ["a"] }],
  init: [{ k: "init", kind: "let", name: "a", value: mx() }],
  if: [{ k: "if", test: mx(), then: L(), else: L() }, { k: "if", test: mx(), then: [], else: [] }],
  while: [
    { k: "while", label: "W", test: mx(), body: L() },
    { k: "while", label: null, body: L() }, // no test: `while (true)`
  ],
  "do-while": [{ k: "do-while", label: null, test: mx(), body: L() }],
  for: [
    { k: "for", label: null, init: mx(), test: mx(), update: mx(), body: L() },
    { k: "for", label: null, init: null, test: mx(), update: mx(), body: L() },
    { k: "for", label: null, init: mx(), test: mx(), update: null, body: L() },
    { k: "for", label: "F", init: null, test: mx(), update: null, body: L() },
  ],
  "for-in": [{ k: "for-in", label: null, decl: "const", left: mx(), right: mx(), body: L() }],
  "for-of": [{ k: "for-of", label: null, decl: null, left: mx(), right: mx(), body: L() }],
  labeled: [{ k: "labeled", label: "B", body: L() }],
  break: [{ k: "break", label: null }, { k: "break", label: "B" }],
  continue: [{ k: "continue", label: null }],
  return: [{ k: "return", arg: mx() }, { k: "return", arg: null }],
  throw: [{ k: "throw", arg: mx() }],
  try: [
    { k: "try", block: L(), param: "e", handler: L(), finalizer: L() },
    { k: "try", block: L(), param: null, handler: L() },
    { k: "try", block: L(), param: "e", handler: L(), hasCatch: false, finalizer: L() },
  ],
  switch: [
    { k: "switch", disc: mx(), cases: [{ test: mx(), body: L() }, { test: null, body: L() }, { test: mx(), body: L() }] },
    { k: "switch", disc: mx(), cases: [{ test: null, body: L() }] }, // default only
    { k: "switch", disc: mx(), cases: [] },
  ],
  func: [{ k: "func", name: "f", params: [], body: L() }], // table leaf: `walk` crosses into it by design
  classdecl: [{ k: "classdecl", name: "C", value: mx() }],
  directive: [{ k: "directive", text: "use strict" }],
  iife: [{ k: "iife", body: L() }],
  comment: [{ k: "comment", text: "plain" }],
  raw: [{ k: "raw", text: "raw" }],
};
const ALL: readonly Stmt[] = Object.values(SAMPLES).flat();
const TABLE: readonly Stmt[] = ALL.filter((s) => s.k !== "func");

const isMarker = (s: Stmt): s is Extract<Stmt, { k: "comment" }> => s.k === "comment" && /^M\d+$/.test(s.text);
const sentinels = (s: Stmt): string[] => {
  const out: string[] = [];
  const visit = (e: Expr): void => void (e.k === "ident" && /^X\d+$/.test(e.name) && out.push(e.name));
  eachPart(s, visit, () => {});
  return out;
};

test("conformance: walk's visit order equals eachPart's for every sample", () => {
  for (const s of TABLE) {
    const want: string[] = [];
    eachPart(
      s,
      (e) => void (e.k === "ident" && want.push(e.name)),
      (list) => void list.forEach((m) => void (isMarker(m) && want.push(m.text))),
    );
    // walk visits the lists' statements as they are reached, interleaved with heads
    const got: string[] = [];
    walk([s], {
      expr: (e) => void (e.k === "ident" && got.push(e.name)),
      stmt: (m) => void (isMarker(m) && got.push(m.text)),
    });
    assert.deepEqual(got, want, `${s.k}: walk order differs from the table`);
  }
});

const identityFs = (s: Stmt): Stmt => s;
const bumpX = (e: Expr, target: string): Expr => (e.k === "ident" && e.name === target ? { k: "ident", name: `${target}'` } : e);

test("conformance: mapStmts keeps identity when nothing changes, like mapParts", () => {
  for (const s of ALL) {
    const list = [s];
    assert.equal(mapStmts(list, identityFs), list, `${s.k}: mapStmts changed an untouched list`);
    assert.equal(mapParts(s, (e) => e, (l) => mapStmts(l, identityFs)), s, `${s.k}: mapParts changed an untouched stmt`);
  }
});

test("conformance: replacing any one part gives the same result through mapStmts and mapParts", () => {
  for (const s of TABLE) {
    const targets: { readonly fx: (e: Expr) => Expr; readonly fs: (m: Stmt) => Stmt; readonly what: string }[] = [];
    for (const name of sentinels(s)) targets.push({ fx: (e) => bumpX(e, name), fs: identityFs, what: name });
    const markers: string[] = [];
    eachPart(s, () => {}, (list) => void list.forEach((m) => void (isMarker(m) && markers.push(m.text))));
    for (const text of markers) {
      targets.push({ fx: (e) => e, fs: (m) => (isMarker(m) && m.text === text ? { k: "comment", text: `${text}'` } : m), what: text });
    }
    for (const { fx, fs, what } of targets) {
      const viaMap = mapStmts([s], fs, fx)[0]!;
      const viaParts = mapParts(s, (e) => fx(e), (l) => mapStmts(l, fs, fx));
      assert.notEqual(viaMap, s, `${s.k}/${what}: replacement lost`);
      assert.deepEqual(viaMap, viaParts, `${s.k}/${what}: mapStmts and mapParts disagree`);
      assert.deepEqual(Object.keys(viaMap).sort(), Object.keys(viaParts).sort(), `${s.k}/${what}: key set differs`);
      if (s.k === "try" && s.finalizer === undefined) assert.equal("finalizer" in viaMap, false, "a finalizer key appeared on a try without one");
      if (s.k === "switch" && viaMap.k === "switch" && viaParts.k === "switch") {
        viaMap.cases.forEach((c, i) => {
          const same = c === s.cases[i];
          assert.equal(same, viaParts.cases[i] === s.cases[i], `switch/${what}: case ${i} identity differs`);
        });
      }
    }
  }
});
