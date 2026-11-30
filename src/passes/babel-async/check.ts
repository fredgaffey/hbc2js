// spec 34 section 3.4 -- independent re-derivation: `after` differs from
// `before` in exactly one expression; that expression was a proved-helper
// call on a generator in `before`, and is in `after` an async function whose
// body is the generator's with each yield, in order, an await of the same
// operand -- and nothing else changed.
import type { Expr, Stmt } from "../ast.ts";
import { walk } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { genRefusal, helperSlot } from "./match.ts";

const list = (x: unknown): readonly Stmt[] => (Array.isArray(x) ? (x as readonly Stmt[]) : [x as Stmt]);
const asText = (x: unknown): string => JSON.stringify(x);

export function check(before: readonly Stmt[] | Stmt, after: readonly Stmt[] | Stmt, ctx?: PassContext): CheckResult {
  const b = list(before);
  const a = list(after);
  const calls: (Expr & { k: "call" })[] = [];
  walk(b, { expr: (e) => { if (e.k === "call" && e.args.length === 1 && e.args[0]!.k === "func" && e.args[0]!.generator === true && helperSlot(e.callee) !== null) calls.push(e); } });
  // Exactly one candidate must explain the diff: substitute each in turn.
  for (const c of calls) {
    const gen = c.args[0] as Expr & { k: "func" };
    const slot = helperSlot(c.callee)!;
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
