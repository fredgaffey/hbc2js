// spec 34 section 3.4 -- independent re-derivation: `after` differs from
// `before` in exactly one expression; that expression was a proved-helper
// call on a generator in `before`, and is in `after` an async function whose
// body is the generator's with each yield, in order, an await of the same
// operand -- and nothing else changed.
import type { Expr, Stmt } from "../ast.ts";
import { identUses, isRegisterName, stmtLists, stmtRegisterUses, walk } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { genRefusal, helperSlot } from "./match.ts";

const list = (x: unknown): readonly Stmt[] => (Array.isArray(x) ? (x as readonly Stmt[]) : [x as Stmt]);
const asText = (x: unknown): string => JSON.stringify(x);

const ENV = /^_e(\d+)_(\d+)$/;
const isDefault = (e: Expr): e is Expr & { k: "member"; obj: Expr & { k: "ident" } } =>
  e.k === "member" && e.obj.k === "ident" && (e.computed ? e.prop.k === "lit" && /^["']default["']$/.test(e.prop.text) : e.prop.k === "ident" && e.prop.name === "default");

/** Independent of match's backward search: replay `list` forward up to the
 *  statement holding `call` (as its whole value), keeping for each register
 *  the env slot it is known to copy (`slot`) or that slot's `.default`
 *  (`dflt`), forgetting a register at any write that is not exactly such a
 *  copy. Then read the callee against that state. */
function registerSlot(fnBody: readonly Stmt[], call: Expr & { k: "call" }): { env: number; slot: number } | null {
  const frames: (readonly Stmt[])[] = [fnBody];
  walk(fnBody, { stmt: (s) => { if (s.k === "func") frames.push(s.body); }, expr: (e) => { if (e.k === "func" && e !== call.args[0]) frames.push(e.body); } });
  for (const [frame, l] of frames.flatMap((f) => stmtLists(f).map((x) => [f, x] as const))) {
    const known = new Map<string, { kind: "slot" | "dflt"; env: number; slot: number }>();
    for (const s of l) {
      const whole = (s.k === "expr" && (s.expr === call || (s.expr.k === "assign" && s.expr.value === call))) || (s.k === "init" && s.value === call) || (s.k === "return" && s.arg === call);
      if (whole) {
        if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "member" && (s.expr.target.obj.k !== "ident" || (s.expr.target.computed && s.expr.target.prop.k !== "lit"))) return null;
        let c: Expr = call.callee;
        const zero = c.k === "seq" && c.exprs.length === 2 && c.exprs[0]!.k === "lit" && c.exprs[0]!.text === "0";
        if (zero) c = (c as Expr & { k: "seq" }).exprs[1]!;
        if (c.k === "ident" && !zero) { const k = known.get(c.name); return k?.kind === "dflt" ? { env: k.env, slot: k.slot } : null; }
        if (isDefault(c)) { const k = known.get(c.obj.name); return k?.kind === "slot" ? { env: k.env, slot: k.slot } : null; }
        return null;
      }
      for (const [reg, u] of stmtRegisterUses(s)) if (u.writes > 0) known.delete(reg);
      for (const name of [...known.keys()]) if (!isRegisterName(name)) { const u = identUses([s], name); if (u.writes > 0 || u.nested > 0) known.delete(name); }
      const tgt = s.k === "init" ? s.name : s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" ? s.expr.target.name : null;
      const val = s.k === "init" ? s.value : s.k === "expr" && s.expr.k === "assign" ? s.expr.value : null;
      if (tgt === null || val === null) continue;
      const tu = isRegisterName(tgt) ? stmtRegisterUses(s).get(tgt) : identUses([s], tgt);
      if (tu?.writes !== 1 || tu.reads !== 0 || tu.nested !== 0) continue;
      if (!isRegisterName(tgt)) { const all = identUses(frame, tgt); if (all.writes !== 1 || all.nested !== 0) continue; }
      const env = val.k === "ident" ? ENV.exec(val.name) : null;
      if (env !== null) known.set(tgt, { kind: "slot", env: Number(env[1]), slot: Number(env[2]) });
      else if (isDefault(val)) {
        const e2 = ENV.exec(val.obj.name);
        const k = known.get(val.obj.name);
        if (e2 !== null) known.set(tgt, { kind: "dflt", env: Number(e2[1]), slot: Number(e2[2]) });
        else if (k?.kind === "slot") known.set(tgt, { kind: "dflt", env: k.env, slot: k.slot });
      }
    }
  }
  return null;
}

export function check(before: readonly Stmt[] | Stmt, after: readonly Stmt[] | Stmt, ctx?: PassContext): CheckResult {
  const b = list(before);
  const a = list(after);
  const calls: (Expr & { k: "call" })[] = [];
  walk(b, { expr: (e) => { if (e.k === "call" && e.args.length === 1 && e.args[0]!.k === "func" && e.args[0]!.generator === true) calls.push(e); } });
  // Exactly one candidate must explain the diff: substitute each in turn.
  for (const c of calls) {
    const gen = c.args[0] as Expr & { k: "func" };
    const slot = helperSlot(c.callee) ?? registerSlot(b, c);
    if (slot === null) continue;
    if (ctx?.module?.babelAsyncSlot?.(slot.env, slot.slot) !== true) continue;
    if (genRefusal(gen) !== null) continue;
    // Re-derive the expected body text: the generator's, yield -> await.
    const genText = asText({ ...gen, generator: undefined });
    const want = genText.replace(/\{"k":"yield","arg":(.*?),"delegate":false\}/g, (_m, arg: string) => `{"k":"await","arg":${arg}}`);
    if (want.includes('"k":"yield"')) continue;
    const callText = asText(c);
    const bt = asText(b);
    const at = asText(a);
    const i = bt.indexOf(callText);
    if (i < 0 || bt.indexOf(callText, i + 1) >= 0) continue;
    const parsed = JSON.parse(want) as Record<string, unknown>;
    delete parsed.generator;
    const expected = bt.slice(0, i) + asText({ ...parsed, async: true }) + bt.slice(i + callText.length);
    if (JSON.stringify(JSON.parse(expected)) === JSON.stringify(JSON.parse(at))) return { ok: true };
  }
  return { ok: false, reason: "after is not before with one proved Babel-helper call on a generator replaced by that generator as an async function (spec 34 R-B1..R-B5)" };
}
