// Statement-list structure for stage B (split out of ./ast-walk.ts,
// astwalk-split-1215, moved verbatim): site enumeration (`stmtLists`), the
// same-frame continuation model (`continuationAfter`, `sameFrameBody`,
// `enclosingResumeBody`, `handlerEndsAbruptly`, `leavesEarly`) and `spliceList`.
// Rungs never import this file (D12a): ./ast.ts re-exports the public names.
import { workCounters } from "../util/work-counters.ts";
import type { Stmt } from "../emit/ast.ts";
import { childLists, mapChildLists } from "../emit/stmt-shape.ts";

// ---------------------------------------------------------------------------
// F1 — site enumeration and splice.
// ---------------------------------------------------------------------------

/**
 * Every statement list reachable from `body`, innermost first (post-order),
 * skipping any `k:"func"` statement's or `func` expression's body: both are
 * a separate site, already processed under their own context (`emitOne`
 * recurses child-first). Lists compare by object identity, so the driver's
 * `refused` set works exactly as in stage A.
 */
export function stmtLists(body: readonly Stmt[], opts?: { readonly sameFrame?: boolean }): readonly (readonly Stmt[])[] {
  const out: (readonly Stmt[])[] = [];
  const intoSameFrame = opts?.sameFrame === true;
  const visit = (list: readonly Stmt[]): void => {
    for (const s of list) {
      switch (s.k) {
        case "return": {
          // `opts.sameFrame` (Pass.sameFrame): the generator/async resume
          // closure is this frame's own body, re-entered per resume.
          const resume = intoSameFrame ? sameFrameBody(s) : null;
          if (resume !== null) visit(resume);
          break;
        }
        default:
          for (const l of childLists(s)) visit(l); // "func": a separate site (stmt-shape frame rule)
          break;
      }
    }
    out.push(list);
  };
  visit(body);
  return out;
}
export function handlerEndsAbruptly(handler: readonly Stmt[]): boolean {
  const last = handler[handler.length - 1];
  return last !== undefined && ((last.k === "return" && sameFrameBody(last) === null) || last.k === "throw") && !handler.some(leavesEarly);
}

/**
 * What can run, in the same frame, after `list` finishes normally: the
 * statements after it in each enclosing list up to `fnBody`, where an
 * enclosing loop contributes the whole loop statement (the next iteration
 * re-enters its body at the top), a `try` block or handler first runs the
 * `finalizer`, a `switch` case falls through into the later cases' bodies, and
 * a `sameFrame` resume closure (`sameFrameBody`) is re-entered at its top.
 * A list's own `list.slice(i)` is NOT the rest of the function when `list` is
 * nested -- in particular the body of an emitter-reconstructed IIFE
 * (`src/emit/iife-reconstruct.ts`, spec 27) shares the enclosing function's
 * registers, so a register written inside it can be read after the
 * `(function () { ... })();` statement (sweep finding #37634, fn#7952 of the
 * react-navigation example: `return r3` after the IIFE). A "dead after the
 * run" proof over a nested list must scan `[...list.slice(end), ...continuationAfter(fnBody, list)]`.
 * Empty for `fnBody` itself and for a list not reachable from it (e.g. a
 * `slice` copy). Exceptional edges are `exceptionLiveRegisters`' job.
 * Memoised per `fnBody` object; each list's continuation is built on first use.
 */
export function continuationAfter(fnBody: readonly Stmt[], list: readonly Stmt[]): readonly Stmt[] {
  if (list === fnBody) return NO_STMTS;
  let m = continuationMemo.get(fnBody);
  if (m === undefined) {
    workCounters.coldContinuation++;
    const lazy = new Map<readonly Stmt[], { value?: readonly Stmt[]; readonly make: () => readonly Stmt[] }>();
    const visit = (l: readonly Stmt[], cont: () => readonly Stmt[]): void => {
      l.forEach((s, i) => {
        let restMemo: readonly Stmt[] | undefined;
        const rest = (): readonly Stmt[] => (restMemo ??= [...l.slice(i + 1), ...cont()]);
        const child = (c: readonly Stmt[], make: () => readonly Stmt[]): void => {
          if (!lazy.has(c)) lazy.set(c, { make });
          visit(c, make);
        };
        switch (s.k) {
          case "return": {
            const resume = sameFrameBody(s);
            if (resume !== null) child(resume, () => resume);
            break;
          }
          case "if":
            child(s.then, rest);
            child(s.else, rest);
            break;
          case "while":
          case "do-while":
          case "for":
          case "for-in":
          case "for-of":
            child(s.body, () => [s, ...rest()]);
            break;
          case "labeled":
          case "iife":
            child(s.body, rest);
            break;
          case "try": {
            const fin = s.finalizer ?? [];
            child(s.block, () => [...fin, ...rest()]);
            child(s.handler, () => [...fin, ...rest()]);
            child(fin, rest);
            break;
          }
          case "switch":
            s.cases.forEach((c, k) => child(c.body, () => [...s.cases.slice(k + 1).flatMap((d) => d.body), ...rest()]));
            break;
          default:
            break; // "func": another frame
        }
      });
    };
    visit(fnBody, () => NO_STMTS);
    m = lazy;
    continuationMemo.set(fnBody, m);
  }
  const e = m.get(list);
  if (e === undefined) return NO_STMTS;
  return (e.value ??= e.make());
}
const NO_STMTS: readonly Stmt[] = [];
const continuationMemo = new WeakMap<readonly Stmt[], Map<readonly Stmt[], { value?: readonly Stmt[]; readonly make: () => readonly Stmt[] }>>();

/** The body of the `sameFrame` resume closure when `s` is the emitter's
 *  `return function (__sent, __isReturn, __isThrow) { ... }` (v84/94/96
 *  generator and async lowering, `src/emit/function.ts`), else `null`. That
 *  closure is not a second Hermes function: it shares this frame's registers
 *  and is re-entered at its top on every resume. */
export function sameFrameBody(s: Stmt): readonly Stmt[] | null {
  return s.k === "return" && s.arg !== null && s.arg.k === "func" && s.arg.sameFrame === true ? s.arg.body : null;
}

/** The `sameFrame` resume-closure body (see `sameFrameBody`) among
 *  `fnBody`'s top-level statements that contains `target` (by identity, at
 *  any depth short of a nested `func`), or `null`. */
export function enclosingResumeBody(fnBody: readonly Stmt[], target: readonly Stmt[]): readonly Stmt[] | null {
  for (const s of fnBody) {
    const resume = sameFrameBody(s);
    if (resume !== null && stmtLists(resume, { sameFrame: true }).includes(target)) return resume;
  }
  return null;
}

/** How many occurrences of `target` the `spliceList` calls since the last
 *  reset replaced (`applyAstPasses` resets it before each splice). P-1 F1's
 *  nested carry is exact only when it is exactly one: one window edit of the
 *  whole same-frame tree. Module state, so the driver (./ast-driver.ts)
 *  resets and reads it through the two functions below. */
let spliceHits = 0;
export function resetSpliceHits(): void {
  spliceHits = 0;
}
export function spliceHitCount(): number {
  return spliceHits;
}

/** Replace `target` (by identity) with `repl`, rebuilding only the spine —
 *  mirrors `driver.ts`'s `splice`, at list granularity. Never descends into a
 *  `func` body: that is a different site's tree. */
export function spliceList(root: readonly Stmt[], target: readonly Stmt[], repl: readonly Stmt[]): readonly Stmt[] {
  if (root === target) {
    spliceHits++;
    return repl;
  }
  let changed = false;
  const next = root.map((s) => {
    const r = spliceInStmt(s, target, repl);
    if (r !== s) changed = true;
    return r;
  });
  return changed ? next : root;
}

function spliceInStmt(s: Stmt, target: readonly Stmt[], repl: readonly Stmt[]): Stmt {
  switch (s.k) {
    case "return": {
      // A `sameFrame` resume closure is this frame's own body (`sameFrameBody`).
      const resume = sameFrameBody(s);
      if (resume === null || s.arg === null || s.arg.k !== "func") return s;
      const body = spliceList(resume, target, repl);
      return body === resume ? s : { ...s, arg: { ...s.arg, body } };
    }
    default:
      return mapChildLists(s, (l) => spliceList(l, target, repl)); // never a `func` body (stmt-shape frame rule)
  }
}


/** A `break`/`continue` inside `s` to a label `s` does not declare (or an
 *  unlabeled one: conservatively an exit). Nested functions are their own
 *  label space and are skipped. */
export function leavesEarly(s: Stmt): boolean {
  const declared = new Set<string>();
  let out = false;
  // `loops`/`breakables`: enclosing loops / loops+switches inside `s`, the
  // targets of an unlabeled `continue` / `break`.
  const go = (xs: readonly Stmt[], loops: number, breakables: number): void => {
    for (const x of xs) {
      if (out) return;
      switch (x.k) {
        case "break":
          if (x.label === null ? breakables === 0 : !declared.has(x.label)) out = true;
          break;
        case "continue":
          if (x.label === null ? loops === 0 : !declared.has(x.label)) out = true;
          break;
        case "labeled":
          declared.add(x.label);
          go(x.body, loops, breakables);
          break;
        case "if":
          go(x.then, loops, breakables);
          go(x.else, loops, breakables);
          break;
        case "while":
        case "do-while":
        case "for":
        case "for-in":
        case "for-of":
          if (x.label !== null) declared.add(x.label);
          go(x.body, loops + 1, breakables + 1);
          break;
        case "iife":
          go(x.body, 0, 0);
          break;
        case "try":
          go(x.block, loops, breakables);
          go(x.handler, loops, breakables);
          go(x.finalizer ?? [], loops, breakables);
          break;
        case "switch":
          for (const c of x.cases) go(c.body, loops, breakables + 1);
          break;
        default:
          break;
      }
    }
  };
  go([s], 0, 0);
  return out;
}
