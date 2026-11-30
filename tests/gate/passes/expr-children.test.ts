// walkaudit-1130 (after the a21 computed-key miscompile, fixture 681): every
// expression walker must see every sub-expression slot. One sample per Expr
// kind puts a distinct sentinel register in EVERY slot that is evaluated in
// the node's own frame; the canonical one-level enumerators (`exprChildren`,
// `mapExprChildren`) and the shared walkers built on the same field set
// (`walk`, `mapExpr`, `registerUses`, `defUse`) must each reach all of them.
// A pass's private walker falls back to the canonical pair (see the lint at
// the end), so a new field added to src/emit/ast.ts breaks this test, not a
// corpus app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { defUse, exprChildren, mapExpr, mapExprChildren, registerUses, walk } from "../../../src/passes/ast.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";

function samples(): { name: string; e: Expr; sentinels: string[] }[] {
  const out: { name: string; e: Expr; sentinels: string[] }[] = [];
  const add = (name: string, build: (s: () => Expr) => Expr): void => {
    const sentinels: string[] = [];
    const s = (): Expr => {
      const n = `r${100 + sentinels.length}`;
      sentinels.push(n);
      return { k: "ident", name: n };
    };
    out.push({ name, e: build(s), sentinels });
  };
  const L: Expr = { k: "lit", text: "0" };
  add("member", (s) => ({ k: "member", obj: s(), prop: s(), computed: true }));
  add("optmember", (s) => ({ k: "optmember", obj: s(), prop: s(), computed: true }));
  add("call", (s) => ({ k: "call", callee: s(), args: [s(), s()] }));
  add("optcall", (s) => ({ k: "optcall", callee: s(), args: [s()], thisIsBase: false }));
  add("new", (s) => ({ k: "new", callee: s(), args: [s()] }));
  add("bin", (s) => ({ k: "bin", op: "+", left: s(), right: s() }));
  add("logical", (s) => ({ k: "logical", op: "??", left: s(), right: s() }));
  add("unary", (s) => ({ k: "unary", op: "!", arg: s() }));
  add("assign", (s) => ({ k: "assign", target: { k: "member", obj: s(), prop: s(), computed: true }, value: s() }));
  add("cond", (s) => ({ k: "cond", test: s(), then: s(), else: s() }));
  add("array+spread", (s) => ({ k: "array", elements: [s(), { k: "spread", arg: s() }] }));
  add("object", (s) => ({ k: "object", props: [{ key: "a", computed: false, value: s() }, { key: "[k]", computed: true, keyExpr: s(), value: s() }, { k: "spreadProp", arg: s() }] }));
  add("seq", (s) => ({ k: "seq", exprs: [s(), s()] }));
  add("template", (s) => ({ k: "template", quasis: ["a", "b", "c"], exprs: [s(), s()] }));
  add("tagged", (s) => ({ k: "tagged", tag: s(), quasi: { k: "template", quasis: ["a", "b"], exprs: [s()] } }));
  add("jsx automatic", (s) => ({ k: "jsx", tag: s(), tagDisplay: s(), attrs: [{ name: "a", value: s() }, { spread: s() }], children: [{ k: "expr", expr: s() }, { k: "text", lit: L }], selfClosing: false, factory: { runtime: "automatic", callee: s(), key: s(), childrenAt: 1, childrenShape: "array", rest: [s()] } }));
  add("jsx classic", (s) => ({ k: "jsx", tag: s(), attrs: [], children: [{ k: "expr", expr: s() }], selfClosing: false, factory: { runtime: "classic", callee: s(), nullProps: s() } }));
  add("destructure", (s) => ({ k: "destructure", source: s(), pattern: { k: "pobj", props: [{ key: "a", value: { k: "pel", target: { k: "pid", name: "t0" }, init: s() } }, { key: "b", value: { k: "pel", target: { k: "parr", elements: [{ k: "hole" }, { k: "pel", target: { k: "pid", name: "t1" }, init: s() }, { k: "prest", target: { k: "pid", name: "t2" } }] } } }] } }));
  add("yield", (s) => ({ k: "yield", arg: s(), delegate: false }));
  add("await", (s) => ({ k: "await", arg: s() }));
  add("class", (s) => ({ k: "class", name: null, superClass: s(), members: [{ kind: "method", static: false, computed: true, key: s(), value: { k: "func", name: null, params: [], body: [] } }, { kind: "field", static: true, computed: true, key: s(), value: s() }, { kind: "field", static: false, computed: false, key: { k: "lit", text: "x" }, value: s() }] }));
  return out;
}

const deepChildren = (e: Expr, out: Set<string>): void => {
  if (e.k === "ident") out.add(e.name);
  for (const c of exprChildren(e)) deepChildren(c, out);
};
const stmt = (e: Expr): Stmt[] => [{ k: "expr", expr: e }];
const renamedBy = (e: Expr, map: (e: Expr) => Expr): Set<string> => {
  const seen = new Set<string>();
  walk(stmt(map(e)), { expr: (x) => { if (x.k === "ident") seen.add(x.name); } });
  return seen;
};
const rn = (x: Expr): Expr => (x.k === "ident" && /^r\d+$/.test(x.name) ? { k: "ident", name: `z_${x.name}` } : x);

for (const { name, e, sentinels } of samples()) {
  test(`walkaudit-1130 ${name}: every sub-expression slot is enumerated by every walker`, () => {
    const viaChildren = new Set<string>();
    deepChildren(e, viaChildren);
    const viaWalk = new Set<string>();
    walk(stmt(e), { expr: (x) => { if (x.k === "ident") viaWalk.add(x.name); } });
    const uses = registerUses(stmt(e));
    const du = defUse(stmt(e));
    const deepMapChildren = (x: Expr): Expr => rn(mapExprChildren(x, deepMapChildren));
    const afterChildren = renamedBy(e, deepMapChildren);
    const afterMapExpr = renamedBy(e, (x) => mapExpr(x, rn));
    for (const r of sentinels) {
      assert.ok(viaChildren.has(r), `exprChildren misses ${r}`);
      assert.ok(viaWalk.has(r), `walk misses ${r}`);
      assert.ok(uses.has(r), `registerUses misses ${r}`);
      assert.ok(du.has(r), `defUse misses ${r}`);
      assert.ok(afterChildren.has(`z_${r}`) && !afterChildren.has(r), `mapExprChildren misses ${r}`);
      assert.ok(afterMapExpr.has(`z_${r}`) && !afterMapExpr.has(r), `mapExpr misses ${r}`);
    }
    // Identity is kept when nothing changes.
    assert.equal(mapExprChildren(e, (x) => x), e);
  });
}

test("walkaudit-1130: no pass walks object props through the keyExpr-blind idiom", () => {
  // `"k" in p ? p.arg : p.value` drops a computed key's expression (fixture
  // 681); a private walker uses `propParts`/`exprChildren` instead.
  const dir = join(repoRoot(), "src", "passes");
  const offenders: string[] = [];
  const scan = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) scan(p);
      else if (p.endsWith(".ts") && /"k" in p \? p\.arg : p\.value/.test(readFileSync(p, "utf8"))) offenders.push(p.slice(repoRoot().length + 1));
    }
  };
  scan(dir);
  assert.deepEqual(offenders, []);
});
