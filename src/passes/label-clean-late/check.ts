// label-clean-late checker — spec 06 §9. Re-derives the edit from `before`
// and `after` alone, with its own traversal (it never calls the matcher):
//
//   1. `after` is `before` with exactly one labelled statement replaced by a
//      run of statements (common prefix + common suffix cover the rest);
//   2. that run is the labelled body with only tail-position `break L`
//      statements removed (re-walked here: last statement, through `if` arms);
//   3. no `break L` / `continue L` survives in the run;
//   4. the body declares no block-scoped binding at its top level;
//   5. `after` parses — in the label/loop context `before` itself needs
//      (`parsesInContextOf`: the driver hands over inner lists that hold a
//      `break` to a label outside them) — and references no free name
//      `before` did not.
import { freeNames, parsesInContextOf } from "../ast.ts";
import type { Stmt } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

function stripTail(list: readonly Stmt[], label: string): readonly Stmt[] {
  if (list.length === 0) return list;
  const last = list[list.length - 1]!;
  const init = list.slice(0, -1);
  if (last.k === "break" && last.label === label) return init;
  if (last.k === "if") return [...init, { ...last, then: stripTail(last.then, label), else: stripTail(last.else, label) }];
  return list;
}

function mentions(list: readonly Stmt[], label: string): boolean {
  for (const s of list) {
    if ((s.k === "break" || s.k === "continue") && s.label === label) return true;
    const kids: (readonly Stmt[])[] = [];
    if (s.k === "if") kids.push(s.then, s.else);
    else if (s.k === "try") kids.push(s.block, s.handler, s.finalizer ?? []);
    else if (s.k === "switch") for (const c of s.cases) kids.push(c.body);
    else if (s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of" || s.k === "labeled" || s.k === "iife") kids.push(s.body);
    if (kids.some((k) => mentions(k, label))) return true;
  }
  return false;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], _ctx: PassContext): CheckResult {
  let i = 0;
  while (i < before.length && i < after.length && before[i] === after[i]) i++;
  const s = before[i];
  if (s === undefined || s.k !== "labeled") return { ok: false, reason: "no labelled statement at the first difference" };
  const tailLen = before.length - i - 1;
  if (after.length < i + tailLen) return { ok: false, reason: "statements outside the labelled block were removed" };
  for (let k = 0; k < tailLen; k++) if (before[before.length - 1 - k] !== after[after.length - 1 - k]) return { ok: false, reason: "statements after the labelled block changed" };
  const run = after.slice(i, after.length - tailLen);
  if (!same(run, stripTail(s.body, s.label))) return { ok: false, reason: "spliced run is not the body minus its tail breaks" };
  if (mentions(run, s.label)) return { ok: false, reason: "label-still-referenced" };
  for (const t of s.body) {
    if (((t.k === "decl" || t.k === "init") && t.kind !== "var") || t.k === "classdecl" || t.k === "func") return { ok: false, reason: "unwrapping widens a block-scoped binding" };
  }
  if (!parsesInContextOf(before, after)) return { ok: false, reason: "label-clean-late result does not parse" };
  const freeBefore = freeNames(before);
  for (const n of freeNames(after)) if (!freeBefore.has(n)) return { ok: false, reason: `label-clean-late introduced a new free name: ${n}` };
  return { ok: true };
}
