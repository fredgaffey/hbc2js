// destructure object matcher (moved verbatim from match.ts, slice M2 of the
// ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { identUses, isRegisterName } from "../ast.ts";
import type { ObjectPatternSite, ObjectPropSite, ObjectRestSite } from "./sites.ts";
import { asIdentAssign, asTailBreakGuard, collapseDefault, isIdent } from "./shapes.ts";
import { isUndefinedSentinel } from "./array-stages.ts";

// ---------------------------------------------------------------------------
// O — object pattern.
// ---------------------------------------------------------------------------

/** `rT = rSrc.key` — a plain (unconditional) property read. */
function asPlainRead(s: Stmt, rSrc: string): { readonly target: string; readonly key: string } | null {
  const a = asIdentAssign(s);
  if (a === null || a.value.k !== "member" || a.value.computed || a.value.obj.k !== "ident" || a.value.obj.name !== rSrc) return null;
  if (a.value.prop.k !== "lit") return null;
  return { target: a.name, key: propKeyOf(a.value.prop.text) };
}
function propKeyOf(text: string): string {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "string") return v;
  } catch {
    /* fall through */
  }
  return text;
}

/** Tries to parse one labeled block as a run of leading plain reads off
 *  `rSrc` (possibly zero) followed by exactly one defaulted property (the
 *  guard governs the *last* read consumed). `rSrc === null` means the
 *  block's own first read establishes it. */
function parseDefaultedBlock(body: readonly Stmt[], label: string, rSrc: string | null): { readonly rSrc: string; readonly leading: readonly { readonly target: string; readonly key: string }[]; readonly guardedTarget: string; readonly guardedKey: string; readonly init: Expr; readonly u: Expr } | null {
  const reads: { readonly target: string; readonly key: string }[] = [];
  let resolvedSrc = rSrc;
  let i = 0;
  for (;;) {
    const st = body[i];
    if (st === undefined) return null;
    if (resolvedSrc !== null) {
      const r = asPlainRead(st, resolvedSrc);
      if (r !== null) {
        reads.push(r);
        i++;
        continue;
      }
    } else {
      const a = asIdentAssign(st);
      if (a !== null && a.value.k === "member" && !a.value.computed && a.value.obj.k === "ident" && a.value.prop.k === "lit") {
        resolvedSrc = a.value.obj.name;
        reads.push({ target: a.name, key: propKeyOf(a.value.prop.text) });
        i++;
        continue;
      }
      return null;
    }
    break;
  }
  if (reads.length === 0 || resolvedSrc === null) return null;
  const last = reads[reads.length - 1]!;
  const guard = asTailBreakGuard(body[i]!, label);
  if (guard === null || guard.k !== "bin" || guard.op !== "!==" || !isIdent(guard.left) || guard.left.name !== last.target) return null;
  i++;
  const rest = body.slice(i, -1);
  const tail = body[body.length - 1];
  if (tail === undefined || tail.k !== "break" || tail.label !== label) return null;
  const init = collapseDefault(rest, last.target);
  if (init === null) return null;
  return { rSrc: resolvedSrc, leading: reads.slice(0, -1), guardedTarget: last.target, guardedKey: last.key, init, u: guard.right };
}

/** `rEx = {}; rEx.k1 = 0; rEx.k2 = 0; …; rTarget = __hbc_b_copyDataProperties({}, rSrc, rEx);` */
function parseRestUnit(list: readonly Stmt[], i0: number, rSrc: string): { readonly site: ObjectRestSite; readonly next: number } | null {
  let i = i0;
  const initEx = asIdentAssign(list[i]!);
  if (initEx === null || initEx.value.k !== "object" || initEx.value.props.length !== 0) return null;
  const rEx = initEx.name;
  i++;
  const keys: string[] = [];
  while (true) {
    const s = list[i];
    if (s === undefined || s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "member") break;
    const t = s.expr.target;
    if (t.computed || t.obj.k !== "ident" || t.obj.name !== rEx) break;
    if (t.prop.k !== "lit" || s.expr.value.k !== "lit" || s.expr.value.text !== "0") break;
    keys.push(propKeyOf(t.prop.text));
    i++;
  }
  const call = asIdentAssign(list[i]!);
  if (call === null || call.value.k !== "call" || call.value.callee.k !== "ident" || call.value.callee.name !== "__hbc_b_copyDataProperties") return null;
  const args = call.value.args;
  if (args.length !== 3) return null; // 2-arg form is spread-rest's object spread
  if (args[0]!.k !== "object" || args[0]!.props.length !== 0) return null;
  if (!isIdent(args[1]!) || args[1]!.name !== rSrc) return null;
  if (!isIdent(args[2]!) || args[2]!.name !== rEx) return null;
  i++;
  return { site: { excludedKeys: keys, target: call.name }, next: i };
}

export function matchObject(list: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[]): ObjectPatternSite | null {
  let rSrc: string | null = null;
  const props: ObjectPropSite[] = [];
  let rest: ObjectRestSite | null = null;
  let sawDefaultOrRest = false;
  let idx = startIndex;
  for (;;) {
    const s = list[idx];
    if (s === undefined) break;
    if (rSrc !== null) {
      const plain = asPlainRead(s, rSrc);
      if (plain !== null) {
        props.push({ key: plain.key, target: plain.target });
        idx++;
        continue;
      }
    } else {
      // Bootstrap `rSrc` from a leading plain read too, not only from a
      // defaulted block's own first read (`parseDefaultedBlock` does the
      // same bootstrap for its own case) — a run may start with one or more
      // unconditional properties before the first default/rest.
      const a = asIdentAssign(s);
      if (a !== null && a.value.k === "member" && !a.value.computed && a.value.obj.k === "ident" && a.value.prop.k === "lit") {
        rSrc = a.value.obj.name;
        props.push({ key: propKeyOf(a.value.prop.text), target: a.name });
        idx++;
        continue;
      }
    }
    if (s.k === "labeled") {
      const blk = parseDefaultedBlock(s.body, s.label, rSrc);
      if (blk !== null) {
        if (rSrc !== null && blk.rSrc !== rSrc) break;
        rSrc = blk.rSrc;
        for (const r of blk.leading) props.push({ key: r.key, target: r.target });
        if (!isRegisterName(blk.guardedTarget)) return null; // non-register-target
        if (!isUndefinedSentinel(blk.u, fnBody)) return null; // not-undefined-guard
        props.push({ key: blk.guardedKey, target: blk.guardedTarget, init: blk.init });
        sawDefaultOrRest = true;
        idx++;
        continue;
      }
    }
    if (rSrc !== null && rest === null) {
      const r = parseRestUnit(list, idx, rSrc);
      if (r !== null) {
        rest = r.site;
        sawDefaultOrRest = true;
        idx = r.next;
        continue; // rest is always last (nothing legal follows it in this grammar)
      }
    }
    break;
  }
  if (rSrc === null || !sawDefaultOrRest) return null; // plain-reads-only / nothing found
  for (const p of props) if (!isRegisterName(p.target)) return null;
  // source-clobbered (§4 precondition 9): a write to `rSrc` anywhere in the
  // run other than at the very last statement is refused — `greet`'s own
  // `r2 = r2.greeting` (the last plain read, reusing `rSrc`'s register as
  // its own target) is the one legal exception (§2.5).
  // gen1-1214 (fixture 1120): the write may also sit INSIDE an earlier
  // statement — a defaulted block whose guarded target (or default init)
  // reuses `rSrc`, as a nested-object default `r: { p: z = 5 } = {}` lowers
  // (`L: { r1 = r1.r; if (r1 !== u) break L; r1 = {}; }` then `r2 = r1.p`
  // off the NEW r1) — so count every write, not just top-level ones.
  for (let k = startIndex; k < idx - 1; k++) {
    if (identUses([list[k]!], rSrc).writes > 0) return null;
  }
  const endIndex = idx;
  return { kind: "object", startIndex, endIndex, source: { k: "ident", name: rSrc }, props, rest };
}
