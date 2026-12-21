// Conformance: `walk` and `mapStmts` (src/passes/ast.ts) keep hand-written
// per-kind switches for speed (design/stmtshape-perf.md option C); the
// stmt-shape table (src/emit/stmt-shape.ts) is the specification. This test
// locks the two together over exhaustive samples, every optional-slot variant
// included. A new statement kind fails typecheck here (SAMPLES must carry at
// least one sample of exactly that kind) and in the switches (assertNever); a
// new field on an existing kind fails typecheck at PINNED and, at run time,
// when no sample carries it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { mapStmts, walk } from "../../../src/passes/ast.ts";
import { eachPart, mapParts } from "../../../src/emit/stmt-shape.ts";

let n = 0;
const mx = (): Expr => ({ k: "ident", name: `X${n++}` });
const L = (): readonly Stmt[] => [{ k: "comment", text: `M${n++}` }];

type Of<K extends Stmt["k"]> = Stmt extends infer T ? (T extends { readonly k: infer KK } ? (K extends KK ? T : never) : never) : never;
const O = { fn: 0, start: 0, end: 1 };
/** Non-empty per kind, and every sample is of the kind it is filed under. */
const SAMPLES: { readonly [K in Stmt["k"]]: readonly [Of<K>, ...Of<K>[]] } = {
  expr: [{ k: "expr", expr: mx(), origin: O }],
  decl: [{ k: "decl", kind: "let", names: ["a"] }],
  init: [{ k: "init", kind: "let", name: "a", value: mx() }],
  if: [
    { k: "if", test: mx(), then: L(), else: L() },
    { k: "if", test: mx(), then: [], else: [] },
    { k: "if", test: mx(), then: L(), else: L(), elseIf: true, origin: O },
  ],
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
    { k: "try", block: L(), param: "e", handler: L(), finalizer: [] }, // present but empty
  ],
  switch: [
    { k: "switch", disc: mx(), cases: [{ test: mx(), body: L() }, { test: null, body: L() }, { test: mx(), body: L() }] },
    { k: "switch", disc: mx(), cases: [{ test: null, body: L() }] }, // default only
    { k: "switch", disc: mx(), cases: [] },
  ],
  func: [
    { k: "func", name: "f", params: [], body: L(), arrow: true },
    { k: "func", name: "g", params: [{ name: "a", init: mx() }, { name: "r", rest: true }, { name: "b", init: mx() }], body: L(), generator: true, async: true, classCtor: true },
  ], // outside the table; `walk` crosses into it by design (see the func test below)
  classdecl: [{ k: "classdecl", name: "C", value: mx() }],
  directive: [{ k: "directive", text: "use strict" }],
  iife: [{ k: "iife", body: L() }],
  comment: [{ k: "comment", text: "plain" }],
  raw: [{ k: "raw", text: "raw" }],
};
/** Every key each kind may carry. A new field on a kind is a typecheck error
 *  here (`Unpinned`), and then a runtime failure until a sample carries it. */
const PINNED = {
  expr: ["k", "expr", "origin"],
  decl: ["k", "kind", "names", "origin"],
  init: ["k", "kind", "name", "value", "origin"],
  if: ["k", "test", "then", "else", "elseIf", "origin"],
  while: ["k", "label", "test", "body", "origin"],
  "do-while": ["k", "label", "test", "body", "origin"],
  for: ["k", "label", "init", "test", "update", "body", "origin"],
  "for-in": ["k", "label", "decl", "left", "right", "body", "origin"],
  "for-of": ["k", "label", "decl", "left", "right", "body", "origin"],
  labeled: ["k", "label", "body"],
  break: ["k", "label", "origin"],
  continue: ["k", "label", "origin"],
  return: ["k", "arg", "origin"],
  throw: ["k", "arg", "origin"],
  try: ["k", "block", "param", "handler", "hasCatch", "finalizer"],
  switch: ["k", "disc", "cases", "origin"],
  func: ["k", "name", "params", "body", "generator", "async", "classCtor", "arrow"],
  classdecl: ["k", "name", "value"],
  directive: ["k", "text"],
  iife: ["k", "body"],
  comment: ["k", "text"],
  raw: ["k", "text"],
} as const satisfies { readonly [K in Stmt["k"]]: readonly (keyof Of<K>)[] };
type Unpinned = { [K in Stmt["k"]]: Exclude<keyof Of<K>, (typeof PINNED)[K][number]> }[Stmt["k"]];
const noUnpinned: [Unpinned] extends [never] ? true : never = true;

/** Every sample again with `origin` set where the kind has one (a rebuild that drops it must show). */
const ORIGINATED: readonly Stmt[] = Object.values(SAMPLES).flat().map((s) => ((PINNED[s.k] as readonly string[]).includes("origin") ? ({ ...s, origin: O } as Stmt) : s));
const ALL: readonly Stmt[] = [...Object.values(SAMPLES).flat(), ...ORIGINATED];
const TABLE: readonly Stmt[] = ALL.filter((s) => s.k !== "func");

test("conformance: samples are filed under their kind and carry every pinned key", () => {
  assert.equal(noUnpinned, true);
  for (const [kind, list] of Object.entries(SAMPLES) as [Stmt["k"], readonly Stmt[]][]) {
    assert.ok(list.length > 0, `${kind}: no samples`);
    const seen = new Set<string>();
    for (const s of list) {
      assert.equal(s.k, kind, `a ${s.k} sample is filed under ${kind}`);
      for (const key of Object.keys(s)) {
        assert.ok((PINNED[kind] as readonly string[]).includes(key), `${kind}: unpinned key ${key}`);
        seen.add(key);
      }
    }
    for (const s of ORIGINATED) if (s.k === kind) for (const key of Object.keys(s)) seen.add(key);
    for (const key of PINNED[kind]) assert.ok(seen.has(key), `${kind}: no sample carries ${key} (a new field the walkers might not know)`);
  }
});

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

test("conformance: several parts changed at once agree through mapStmts and mapParts", () => {
  for (const s of TABLE) {
    const names = sentinels(s);
    const markers: string[] = [];
    eachPart(s, () => {}, (list) => void list.forEach((m) => void (isMarker(m) && markers.push(m.text))));
    if (names.length + markers.length < 2) continue;
    const fx = (e: Expr): Expr => (e.k === "ident" && names.includes(e.name) ? { k: "ident", name: `${e.name}'` } : e);
    const fs = (m: Stmt): Stmt => (isMarker(m) && markers.includes(m.text) ? { k: "comment", text: `${m.text}'` } : m);
    const viaMap = mapStmts([s], fs, fx)[0]!;
    const viaParts = mapParts(s, (e) => fx(e), (l) => mapStmts(l, fs, fx));
    assert.notEqual(viaMap, s, `${s.k}: replacement lost`);
    assert.deepEqual(viaMap, viaParts, `${s.k}: mapStmts and mapParts disagree with all parts changed`);
    assert.deepEqual(Object.keys(viaMap).sort(), Object.keys(viaParts).sort(), `${s.k}: key set differs`);
    assert.equal(sentinels(viaMap).filter((x) => !x.endsWith("'")).length, 0, `${s.k}: a head was missed`);
  }
});

test("conformance: func (outside the table) walks param inits then body, and maps both", () => {
  const f = SAMPLES.func[1]!;
  const inits = f.params.flatMap((q) => (q.init?.k === "ident" ? [q.init.name] : []));
  const got: string[] = [];
  walk([f], {
    expr: (e) => void (e.k === "ident" && got.push(e.name)),
    stmt: (m) => void (isMarker(m) && got.push(m.text)),
  });
  assert.deepEqual(got, [...inits, (f.body[0] as { text: string }).text]);
  const out = mapStmts([f], identityFs, (e) => bumpX(e, inits[1]!))[0]!;
  assert.notEqual(out, f);
  assert.deepEqual(out.k === "func" && out.params.map((q) => q.init?.k === "ident" && q.init.name), [inits[0], false, `${inits[1]}'`]);
  assert.equal(mapStmts([f], identityFs)[0], f);
});

test("conformance: walk's leave fires for iife and func only, after their body", () => {
  for (const s of [SAMPLES.iife[0], SAMPLES.func[0]]) {
    const ev: string[] = [];
    walk([s], { stmt: (m) => void ev.push(`in:${m.k}`), leave: (m) => void ev.push(`out:${m.k}`) });
    assert.deepEqual(ev, [`in:${s.k}`, "in:comment", `out:${s.k}`]);
  }
});
