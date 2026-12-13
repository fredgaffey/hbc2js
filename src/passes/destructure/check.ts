// destructure checker — docs/specs/passes/16-destructure.md §6: expression-
// only, via recompute-and-diff. Nothing here trusts the driver's captured
// match data (`README`): the site is re-derived from `before` alone by
// calling the *same* matcher functions the pass itself uses (so a mutation
// to the rewrite that disagrees with what the matcher actually saw is
// caught), and — independently of that re-derivation — the observable
// effect sequence of a canonical expansion of the *written* pattern is
// diffed against the effect sequence of the matched statements in `before`
// (so a mutation that makes matcher and writer agree with *each other* but
// not with reality is still caught: `expand` shares no code with `match.ts`
// or `rewrite.ts`).
import type { Expr, Pattern, Stmt } from "../ast.ts";
import { continuationAfter, defUse, effectSequence, exceptionLiveRegisters, isRegisterName, liveOnEntry, parsesInContextOf, walk } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { buildPattern, match } from "./match.ts";
import type { DestructureSite } from "./match.ts";

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Spec 16 §8.1 layout (c): whether the run's rest try still opens its
 *  handler with the emitter's `__pc` range guard (an `if` whose arm throws).
 *  Re-derived from the run itself, independently of the matcher. */
function restTryGuarded(run: readonly Stmt[]): boolean {
  let guarded = true;
  const walk = (xs: readonly Stmt[]): void => {
    for (const x of xs) {
      if (x.k === "try") guarded = x.handler[0]?.k === "if";
      for (const key of ["then", "else", "body", "block"] as const) {
        const v = (x as unknown as Record<string, unknown>)[key];
        if (Array.isArray(v)) walk(v as readonly Stmt[]);
      }
    }
  };
  walk(run);
  return guarded;
}

/** §8.9: the run's default abrupt-close trys (every `try` outside the rest
 *  loop), in pattern order, each flagged by whether its handler still opens
 *  with the emitter's `__pc` guard. Re-derived from the run itself. */
function defaultTries(run: readonly Stmt[]): boolean[] {
  const out: boolean[] = [];
  const walkT = (xs: readonly Stmt[]): void => {
    for (const x of xs) {
      if (x.k === "while") continue;
      if (x.k === "try") out.push(x.handler.find((h) => !(h.k === "expr" && h.expr.k === "assign" && h.expr.target.k === "ident" && h.expr.target.name === "__pc"))?.k === "if");
      for (const key of ["then", "else", "body", "block"] as const) {
        const v = (x as unknown as Record<string, unknown>)[key];
        if (Array.isArray(v)) walkT(v as readonly Stmt[]);
      }
    }
  };
  walkT(run);
  return out;
}

function expand(pattern: Pattern, source: Expr, guarded = true, tries: readonly boolean[] = []): readonly Stmt[] {
  const triesLeft = [...tries];
  // A register-*shaped* dummy (`effectSequence`'s `isVisible` treats a real
  // register as invisible plumbing — no `assign` effect — exactly as the
  // original matched run's own register copies are; a non-register-shaped
  // name here would spuriously add `assign` effects this expansion must not
  // have).
  const X: Expr = { k: "ident", name: "r999999" };
  const callStmt = (callee: string, args: readonly Expr[]): Stmt => ({ k: "expr", expr: { k: "assign", target: X, value: { k: "call", callee: { k: "ident", name: callee }, args } } });
  // `__hbc_iterBegin`/`__hbc_iterNext` always return a 2-tuple the real
  // idiom destructures as `__t = call(...); a = __t[0]; b = __t[1];` (F-
  // "tuple-return" helper convention) — `__t` is not a register, so its own
  // assignment IS a visible `assign` effect, and each `__t[0]`/`__t[1]` read
  // is a `member-read`, both load-bearing for this comparison to be exact.
  // `__hbc_iterClose` is called for effect only, as a bare (unassigned)
  // call statement — no tuple, no extra effects.
  const tupleCall = (callee: string, args: readonly Expr[]): readonly Stmt[] => {
    const t: Expr = { k: "ident", name: "__t" };
    const tup = (i: number): Expr => ({ k: "member", obj: t, prop: { k: "lit", text: String(i) }, computed: true });
    return [{ k: "expr", expr: { k: "assign", target: t, value: { k: "call", callee: { k: "ident", name: callee }, args } } }, { k: "expr", expr: { k: "assign", target: X, value: tup(0) } }, { k: "expr", expr: { k: "assign", target: X, value: tup(1) } }];
  };
  if (pattern.k === "parr") {
    const out: Stmt[] = [...tupleCall("__hbc_iterBegin", [source])];
    for (const el of pattern.elements) {
      if (el.k === "hole") {
        out.push(...tupleCall("__hbc_iterNext", [X, X]));
        continue;
      }
      if (el.k === "prest") {
        // §8.1: one loop step, then the pc-tracked append and the standard
        // abrupt-completion protocol (rethrow foreign pcs, close, rethrow).
        // No close block follows: the loop runs the iterator to done.
        out.push({ k: "expr", expr: { k: "assign", target: X, value: { k: "new", callee: { k: "ident", name: "Array" }, args: [{ k: "lit", text: "0" }] } } });
        out.push(...tupleCall("__hbc_iterNext", [X, X]));
        out.push({ k: "expr", expr: { k: "assign", target: { k: "member", obj: X, prop: X, computed: true }, value: X } });
        if (guarded) out.push({ k: "throw", arg: X });
        out.push({ k: "expr", expr: { k: "assign", target: { k: "ident", name: "__exc" }, value: X } });
        out.push({ k: "expr", expr: { k: "call", callee: { k: "ident", name: "__hbc_iterClose" }, args: [X, { k: "lit", text: "true" }] } }, { k: "throw", arg: X });
        return out;
      }
      out.push(...tupleCall("__hbc_iterNext", [X, X]));
      if (el.init !== undefined) out.push({ k: "expr", expr: el.init });
      // §8.9: HBC 98+ evaluate the default inside the abrupt-close try:
      // [guard throw], `__exc = e`, close if not done, rethrow.
      if (el.init !== undefined && triesLeft.length > 0) {
        if (triesLeft.shift() === true) out.push({ k: "throw", arg: X });
        out.push({ k: "expr", expr: { k: "assign", target: { k: "ident", name: "__exc" }, value: X } });
        out.push({ k: "expr", expr: { k: "call", callee: { k: "ident", name: "__hbc_iterClose" }, args: [X, { k: "lit", text: "true" }] } }, { k: "throw", arg: X });
      }
      // §8.2: the element's own PutValue, after its step (and default) and
      // before the next step. Invisible for a register target.
      if (el.target.k === "pid") out.push({ k: "expr", expr: { k: "assign", target: { k: "ident", name: el.target.name }, value: X } });
    }
    out.push({ k: "expr", expr: { k: "call", callee: { k: "ident", name: "__hbc_iterClose" }, args: [X, { k: "lit", text: "false" }] } });
    return out;
  }
  // pobj (the only remaining case: `pid` never appears as a whole pattern)
  if (pattern.k !== "pobj") return [];
  const out: Stmt[] = [];
  const restKeyCount = pattern.props.filter((p) => p.value.k !== "prest").length;
  for (const prop of pattern.props) {
    if (prop.value.k === "prest") {
      for (let k = 0; k < restKeyCount; k++) out.push({ k: "expr", expr: { k: "assign", target: { k: "member", obj: X, prop: { k: "lit", text: "0" }, computed: true }, value: { k: "lit", text: "0" } } });
      out.push(callStmt("__hbc_b_copyDataProperties", [X, X, X]));
      continue;
    }
    out.push({ k: "expr", expr: { k: "member", obj: source, prop: { k: "lit", text: JSON.stringify(prop.key) }, computed: false } });
    if (prop.value.k === "pel" && prop.value.init !== undefined) out.push({ k: "expr", expr: prop.value.init });
  }
  return out;
}

/** §8.4: labels a `break`/`continue` in `list` targets that no labeled
 *  statement (or labeled loop) enclosing it within `list` binds. Function
 *  and class bodies are separate label spaces and are not entered. */
export function freeLabelRefs(list: readonly Stmt[]): ReadonlySet<string> {
  const free = new Set<string>();
  const go = (xs: readonly Stmt[], bound: ReadonlySet<string>): void => {
    for (const s of xs) {
      switch (s.k) {
        case "break":
        case "continue":
          if (s.label !== null && !bound.has(s.label)) free.add(s.label);
          break;
        case "labeled":
          go(s.body, new Set([...bound, s.label]));
          break;
        case "while":
        case "do-while":
        case "for":
        case "for-in":
        case "for-of":
          go(s.body, s.label === null ? bound : new Set([...bound, s.label]));
          break;
        case "if":
          go(s.then, bound);
          go(s.else, bound);
          break;
        case "try":
          go(s.block, bound);
          go(s.handler, bound);
          if (s.finalizer !== undefined) go(s.finalizer, bound);
          break;
        case "switch":
          for (const c of s.cases) go(c.body, bound);
          break;
        default:
          // func / iife / classdecl: own label space; the rest hold no statements.
          break;
      }
    }
  };
  go(list, new Set());
  return free;
}

/** §8.7, re-derived without `match.ts`: every binding or write of `name`
 *  in `fnBody` including nested closures (assign target, `init`, pattern
 *  binding; a nested function/parameter/catch name of the same spelling
 *  counts too, conservatively). Memoised per function body. */
const writesMemo = new WeakMap<readonly Stmt[], Map<string, number>>();
function writesAnywhere(fnBody: readonly Stmt[], name: string): number {
  let m = writesMemo.get(fnBody);
  if (m === undefined) {
    const counts = new Map<string, number>();
    const add = (n: string): void => void counts.set(n, (counts.get(n) ?? 0) + 1);
    const bindings = (p: Pattern): void => {
      if (p.k === "pid") return add(p.name);
      const els = p.k === "parr" ? p.elements : p.props.map((x) => x.value);
      for (const el of els) if (el.k !== "hole") bindings(el.target);
    };
    walk(fnBody, {
      expr: (e) => {
        if (e.k === "assign" && e.target.k === "ident") add(e.target.name);
        if (e.k === "destructure") bindings(e.pattern);
        if (e.k === "func") e.params.forEach((q) => add(q.name));
      },
      stmt: (st) => {
        if (st.k === "init") add(st.name);
        if (st.k === "func") [st.name, ...st.params.map((q) => q.name)].forEach(add);
        if (st.k === "try" && st.param !== null) add(st.param);
      },
    });
    m = counts;
    writesMemo.set(fnBody, m);
  }
  return m.get(name) ?? 0;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  // §6 item 3: exactly one statement replaced a contiguous run.
  let head = 0;
  const minLen = Math.min(before.length, after.length);
  while (head < minLen && before[head] === after[head]) head++;
  let tailBefore = before.length;
  let tailAfter = after.length;
  while (tailBefore > head && tailAfter > head && before[tailBefore - 1] === after[tailAfter - 1]) {
    tailBefore--;
    tailAfter--;
  }
  // Re-derive the site independently from `before` alone (never trust the
  // driver's captured match data) by re-running the real matcher anchored
  // at the same position — every §4 precondition is re-checked inline by
  // doing so, since `matchArray`/`matchObject` embed them.
  const fnBody = ctx.fnBody ?? before;
  const rescan = match(before.slice(head), { ...ctx, fnBody }, continuationAfter(fnBody, before));
  // `match` scans forward for the *first* site in the sublist starting at
  // `head`; since `before[head]` is exactly where the real match began, a
  // sound recomputation must find a site starting at offset 0 of that
  // sublist (`at.offset === 0`) with the same shape.
  if (rescan === null || rescan.at.offset !== 0) return { ok: false, reason: "no destructure site recomputed from before" };
  const site: DestructureSite = rescan.data;
  // The run becomes one destructure statement, preceded only by the
  // recomputed sentinel restores (`u = undefined`, still read after the run).
  const restore = site.kind === "array" ? site.restore : [];
  // §8.3: a peeled lead must be the anchor block's own prefix up to its
  // `__hbc_iterBegin`, free of breaks/continues to that label and of
  // declarations, and re-emitted verbatim first.
  const lead = site.kind === "array" ? (site.lead ?? []) : [];
  if (lead.length > 0) {
    const anchor = before[head]!;
    if (anchor.k !== "labeled" || !sameJson(anchor.body.slice(0, lead.length), lead)) return { ok: false, reason: "the peeled lead is not the anchor block's prefix" };
    const b = anchor.body[lead.length]!;
    if (!(b.k === "expr" && b.expr.k === "assign" && b.expr.value.k === "call" && b.expr.value.callee.k === "ident" && b.expr.value.callee.name === "__hbc_iterBegin")) return { ok: false, reason: "the peeled lead does not end at the iterator begin" };
    let leaves = false;
    walk(lead, { stmt: (s) => {
      if ((s.k === "break" || s.k === "continue") && s.label === anchor.label) leaves = true;
    } });
    if (leaves || lead.some((s) => s.k === "decl" || s.k === "init" || s.k === "func" || s.k === "classdecl" || s.k === "raw" || s.k === "labeled")) return { ok: false, reason: "the peeled lead cannot leave its label" };
    if (!sameJson(after.slice(head, head + lead.length), lead)) return { ok: false, reason: "the peeled lead was not re-emitted verbatim" };
  }
  const ah = head + lead.length;
  const copies = site.kind === "array" ? (site.copies ?? []) : [];
  if (tailAfter !== ah + 1 + restore.length + copies.length) return { ok: false, reason: "destructure did not replace the run with exactly one statement" };
  for (const [k, name] of restore.entries()) {
    const r = after[ah + k]!;
    if (r.k !== "expr" || r.expr.k !== "assign" || r.expr.target.k !== "ident" || r.expr.target.name !== name || r.expr.value.k !== "lit" || r.expr.value.text !== "undefined") return { ok: false, reason: "destructure wrote something other than the sentinel restores before the pattern" };
  }
  const written = after[ah + restore.length]!;
  if (written.k !== "expr" || written.expr.k !== "destructure") return { ok: false, reason: "the replacement statement is not a destructure assignment" };
  const consumedLen = site.endIndex - site.startIndex;
  if (tailBefore - head !== consumedLen) return { ok: false, reason: "destructure consumed the wrong number of statements" };

  const expectedPattern = buildPattern(site);
  if (!sameJson(expectedPattern, written.expr.pattern)) return { ok: false, reason: "the written pattern does not match the recomputed site" };
  if (!sameJson(site.source, written.expr.source)) return { ok: false, reason: "the written source does not match the recomputed site" };

  // §6 item 1: the canonical expansion of what was *written* must have the
  // same observable effect sequence as the matched run actually had.
  const matchedRun = before.slice(head, tailBefore);
  // §8.1 R1: `__pc` stores are compared away on both sides — the recomputed
  // `match` above already proved them unobservable (pcStoresInert).
  const notPc = (e: { readonly k: string; readonly name?: string }): boolean => !(e.k === "assign" && e.name === "__pc");
  const expected = JSON.stringify(effectSequence([...lead, ...expand(written.expr.pattern, written.expr.source, restTryGuarded(matchedRun), defaultTries(matchedRun))]).filter(notPc));
  const actual = JSON.stringify(effectSequence(matchedRun).filter(notPc));
  if (expected !== actual) return { ok: false, reason: "destructure changed the observable effect sequence" };

  // §6 item 5 / §8.4: no matched-run label survives as a break/continue
  // target in `after`. A reference is resolved the way JS does: to the
  // nearest enclosing statement with that label *inside the same function*
  // -- a nested function (or class) starts a fresh label space, and an
  // enclosing `L:` in `after` binds its own `break L`. Only a reference left
  // *free* in `after` can mean the deleted run's label (names are not
  // unique: every function numbers its labels from L0).
  const labels = new Set<string>();
  for (const s of matchedRun) if (s.k === "labeled") labels.add(s.label);
  const free = freeLabelRefs(after);
  if ([...labels].some((l) => free.has(l))) return { ok: false, reason: "label-escape" };

  // §8.7: each `reg = from` after the pattern restores a stage register
  // the run left holding the value it copied into `from`. Re-derived here:
  // the statement is exactly that copy, `from` is a pattern binding this
  // function declares and writes once anywhere (nested closures included),
  // the run's only write of it is `from = reg`, the run never writes `reg`
  // after it, and `reg` is not live into an exception handler.
  {
    const bound = new Set<string>();
    const bind = (p: Pattern): void => {
      if (p.k === "pid") bound.add(p.name);
      else if (p.k === "parr") {
        for (const el of p.elements) if (el.k !== "hole") bind(el.target);
      }
    };
    bind(written.expr.pattern);
    for (const [k, c] of copies.entries()) {
      const s = after[ah + restore.length + 1 + k]!;
      if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident" || s.expr.target.name !== c.reg || s.expr.value.k !== "ident" || s.expr.value.name !== c.from || !isRegisterName(c.reg) || !bound.has(c.from)) return { ok: false, reason: "a stage copy after the pattern is not a register copy of a pattern binding" };
      if (isRegisterName(c.from) || !fnBody.some((d) => d.k === "decl" && d.names.includes(c.from)) || writesAnywhere(fnBody, c.from) !== 1) return { ok: false, reason: `the stage copy source ${c.from} is not a once-written own binding` };
      let header = 0;
      walk(matchedRun, { expr: (e) => {
        if (e.k === "assign" && e.target.k === "ident" && e.target.name === c.from && e.value.k === "ident" && e.value.name === c.reg) header++;
      } });
      // The copy heads a unit block (hermesc's header), and nothing from that
      // block on writes `reg` (statement order, not the matcher's code).
      let at = -1;
      matchedRun.forEach((u, i) => {
        if (at < 0 && u.k === "labeled" && u.body[0]?.k === "expr" && u.body[0].expr.k === "assign" && u.body[0].expr.target.k === "ident" && u.body[0].expr.target.name === c.from && u.body[0].expr.value.k === "ident" && u.body[0].expr.value.name === c.reg) at = i;
      });
      if (header !== 1 || at < 0 || (defUse(matchedRun.slice(at)).get(c.reg)?.defs.length ?? 0) > 0) return { ok: false, reason: `the run does not leave ${c.reg} equal to ${c.from}` };
      if (exceptionLiveRegisters(fnBody, before).has(c.reg)) return { ok: false, reason: `the stage copy ${c.reg} is live into a handler` };
    }
  }

  // Sweep 7 #37633: every register the matched run wrote and the
  // replacement no longer writes must be dead after the run (no read before a
  // fresh definition). Re-derived from the run's own def/use table and the
  // written pattern's binding names, sharing nothing with the matcher's
  // per-role state-escapes sets (which missed the rest loop's step register).
  const kept = new Set<string>();
  const bindNames = (p: Pattern): void => {
    if (p.k === "pid") kept.add(p.name);
    else if (p.k === "parr") {
      for (const el of p.elements) if (el.k !== "hole") bindNames(el.target);
    } else for (const pr of p.props) if (pr.value.k !== "hole") bindNames(pr.value.target);
  };
  bindNames(written.expr.pattern);
  for (const [name, du] of defUse(after.slice(head, tailAfter))) if (du.defs.length > 0) kept.add(name);
  // #37634: past the list's end too -- `before` may be a nested list (a
  // reconstructed IIFE's body, an `if` arm, a loop body) whose registers the
  // rest of the frame still reads (`continuationAfter`).
  // #37732: only an unconditional redefinition kills (`liveOnEntry`): a
  // first def nested in an `if` arm (a throwing path's scratch reuse) does
  // not make the normal path's later read dead.
  const afterRun = liveOnEntry([...before.slice(tailBefore), ...continuationAfter(fnBody, before)]);
  for (const [name, du] of defUse(matchedRun)) {
    if (du.defs.length === 0 || kept.has(name)) continue;
    if (afterRun.has(name)) return { ok: false, reason: `destructure deleted a write of ${name} that is read after the run` };
  }

  if (!parsesInContextOf(before, after)) return { ok: false, reason: "destructure produced unparseable output" };
  return { ok: true };
}
