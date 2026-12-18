// Moved verbatim from ./ast.ts (split slice A4, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
import { workCounters } from "../util/work-counters.ts";
import vm from "node:vm";
import type { Stmt } from "../emit/ast.ts";
import { printParseCheckSource } from "../emit/print.ts";
import { walk } from "./ast-walk.ts";
import { stmtLists } from "./ast-sites.ts";
import { describeLastStubs, recordVerified, stubKnown } from "./parse-stub.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";

// ---------------------------------------------------------------------------
// Free names / parseability.
// ---------------------------------------------------------------------------

/** Names read or written anywhere in `stmts` (including nested `func`
 *  bodies, since a closure's captures matter to the caller) that are not
 *  themselves declared somewhere in `stmts` — `decl`/`init`/a `func`'s own
 *  name and parameters, or a `catch` binding. A conservative, whole-list
 *  approximation (no block scoping): good enough for "would introducing this
 *  name collide with something already free here", which is what a rung
 *  needs it for. */
export function freeNames(stmts: readonly Stmt[]): Set<string> {
  const used = new Set<string>();
  const bound = new Set<string>();
  walk(stmts, {
    expr: (e) => {
      if (e.k === "ident") used.add(e.name);
      else if (e.k === "func") {
        if (e.name !== null) bound.add(e.name);
        // F15: `param.init`'s idents (walked generically by `walk` below)
        // are free of the *outer* list this func node sits in — only the
        // param's own name is bound here.
        for (const param of e.params) bound.add(param.name);
      }
    },
    stmt: (s) => {
      if (s.k === "decl") for (const n of s.names) bound.add(n);
      else if (s.k === "init") bound.add(s.name);
      else if (s.k === "try") { if (s.param !== null) bound.add(s.param); }
      else if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident") bound.add(s.left.name);
      else if (s.k === "func") {
        bound.add(s.name);
        for (const param of s.params) bound.add(param.name);
      }
    },
  });
  for (const b of bound) used.delete(b);
  return used;
}

/** Exact structural identity of two AST values: the same own keys in the
 *  same order (undefined-valued ones included), `Object.is` on every
 *  primitive, recursively; shared subtrees short-circuit. Two such trees
 *  are indistinguishable to any pure function of their contents, so
 *  `identicalTree(a, b)` implies `printProgram(a) === printProgram(b)`:
 *  a rename checker's "undo prints byte-identically" obligation can skip
 *  both prints when it holds and fall back to printing when it does not
 *  (perf2-1130). Never looser than the print comparison it guards. */
export function identicalTree(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return Object.is(a, b);
  const arr = Array.isArray(a);
  if (arr !== Array.isArray(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (arr) {
    const x = a as unknown[], y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!identicalTree(x[i], y[i])) return false;
    return true;
  }
  const kx = Object.keys(a), ky = Object.keys(b);
  if (kx.length !== ky.length) return false;
  for (let i = 0; i < kx.length; i++) {
    if (kx[i] !== ky[i]) return false;
    if (!identicalTree((a as Record<string, unknown>)[kx[i]!], (b as Record<string, unknown>)[kx[i]!])) return false;
  }
  return true;
}

/** `JSON.stringify(a) === JSON.stringify(b)`, without serialising the
 *  subtrees the two share by identity (a rewrite of one list keeps every
 *  other node object), which is most of a whole-function comparison. Falls
 *  back to stringifying wherever JSON's own rules (toJSON, non-finite
 *  numbers, undefined/function members) decide. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return JSON.stringify(a) === JSON.stringify(b);
  if ("toJSON" in a || "toJSON" in b) return JSON.stringify(a) === JSON.stringify(b);
  const arr = Array.isArray(a);
  if (arr !== Array.isArray(b)) return false;
  if (arr) {
    const x = a as unknown[], y = b as unknown[];
    if (x.length !== y.length) return false;
    const elem = (v: unknown): unknown => (v === undefined || typeof v === "function" || typeof v === "symbol" ? null : v);
    for (let i = 0; i < x.length; i++) if (!jsonEqual(elem(x[i]), elem(y[i]))) return false;
    return true;
  }
  const keep = (o: object): string[] => Object.keys(o).filter((k) => { const v = (o as Record<string, unknown>)[k]; return v !== undefined && typeof v !== "function" && typeof v !== "symbol"; });
  const kx = keep(a), ky = keep(b);
  if (kx.length !== ky.length) return false;
  for (let i = 0; i < kx.length; i++) {
    if (kx[i] !== ky[i]) return false;
    if (!jsonEqual((a as Record<string, unknown>)[kx[i]!], (b as Record<string, unknown>)[kx[i]!])) return false;
  }
  return true;
}

/** `true` when `stmts`, wrapped in a throwaway function so a bare
 *  `return`/`break`/`continue` is legal, is syntactically valid JavaScript. */
export function parses(stmts: readonly Stmt[]): boolean {
  // Memoised by list identity (statement lists are immutable): a pass's
  // checker and the driver's whole-function guard routinely ask about the
  // very same list, and each ask is a print plus a full JS parse.
  const memo = parsesMemo.get(stmts);
  if (memo !== undefined) return memo;
  // P-1 F3 (./parse-stub.ts): nested bodies already verified under their
  // exact verdict context print as their directive prologue only.
  // `HBC2JS_PARSE_STUBS=0` turns it off; `HBC2JS_PARSE_STUB_SHADOW=1` also
  // parses the full text and fails loudly on any verdict difference.
  const stubsOn = process.env.HBC2JS_PARSE_STUBS !== "0";
  const reduced = stubsOn ? stubKnown(stmts) : stmts;
  // Byte-identical to `printProgram` of the same wrapper, with unchanged
  // statements' lines reused across calls (parseguard-1214).
  const src = printParseCheckSource(reduced);
  parseCalls++;
  parseBytes += src.length;
  workCounters.parseCalls++;
  workCounters.parseBytes += src.length;
  const ok = vmParses(src);
  if (ok && stubsOn) recordVerified(stmts);
  if (reduced !== stmts && process.env.HBC2JS_PARSE_STUB_SHADOW === "1") {
    const full = vmParses(printParseCheckSource(stmts));
    if (full !== ok) throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `parse-guard stub shadow mismatch: stubbed verdict ${ok}, full verdict ${full} (${describeLastStubs()})`, { section: "passes" });
  }
  parsesMemo.set(stmts, ok);
  return ok;
}
function vmParses(src: string): boolean {
  try {
    new vm.Script(src);
    return true;
  } catch {
    return false;
  }
}
const parsesMemo = new WeakMap<readonly Stmt[], boolean>();
let parseCalls = 0;
let parseBytes = 0;
/** Counted work of the parse guard: memo misses and the bytes handed to
 *  `vm.Script` (the shadow check's extra parse is not counted). */
export function _parseBytesForTests(): { calls: number; bytes: number } {
  return { calls: parseCalls, bytes: parseBytes };
}

/**
 * `parses(after)`, judged in the syntactic context `before` itself needs.
 * The driver offers every stmt list of a function, innermost first, so a
 * list can be a label/loop body that holds `break L0`/`continue L0` to a
 * label outside it, or a bare `break`/`continue` for an enclosing loop --
 * a fragment that never parses standalone. The context is derived from
 * `before` only: one enclosing statement per label `before` leaves to (a
 * labeled loop when some `continue` names it, else a labeled block), plus
 * one unlabeled `while (true)` iff `before` still does not parse without
 * it. That context is accepted only when `before` parses in it, so `after`
 * gains no label or loop `before` did not already sit inside.
 */
export function parsesInContextOf(before: readonly Stmt[], after: readonly Stmt[]): boolean {
  if (parses(after)) return true;
  const wrap = enclosingContext(before);
  return wrap !== null && parses(wrap(after));
}

/** `enclosingContext` depends on `before` alone, and a matcher that keeps
 *  re-offering one list (one candidate per statement in it) would otherwise
 *  re-derive -- and re-parse -- the same wrapper per candidate. */
const enclosingContextMemo = new WeakMap<readonly Stmt[], { readonly wrap: ((stmts: readonly Stmt[]) => readonly Stmt[]) | null }>();
function enclosingContext(before: readonly Stmt[]): ((stmts: readonly Stmt[]) => readonly Stmt[]) | null {
  let m = enclosingContextMemo.get(before);
  if (m === undefined) enclosingContextMemo.set(before, (m = { wrap: deriveEnclosingContext(before) }));
  return m.wrap;
}

function deriveEnclosingContext(before: readonly Stmt[]): ((stmts: readonly Stmt[]) => readonly Stmt[]) | null {
  const declared = new Set<string>();
  const broken = new Set<string>();
  const continued = new Set<string>();
  // Same-frame statements only (`stmtLists` skips function and class member
  // bodies): a label inside a method body (fixture 890's `get v() { L0: ...
  // }`) is not in scope for a `break L0` in this frame (classbase2-1213).
  for (const list of stmtLists(before)) {
    for (const s of list) {
      if (s.k === "labeled") declared.add(s.label);
      else if ((s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of") && s.label !== null) declared.add(s.label);
      else if (s.k === "break" && s.label !== null) broken.add(s.label);
      else if (s.k === "continue" && s.label !== null) continued.add(s.label);
    }
  }
  const free = [...new Set([...broken, ...continued])].filter((l) => !declared.has(l)).sort();
  const labels = (stmts: readonly Stmt[]): readonly Stmt[] =>
    free.reduce<readonly Stmt[]>((body, label) => [continued.has(label) ? { k: "while", label, body } : { k: "labeled", label, body }], stmts);
  const loop = (stmts: readonly Stmt[]): readonly Stmt[] => labels([{ k: "while", label: null, body: stmts }]);
  if (free.length > 0 && parses(labels(before))) return labels;
  if (parses(loop(before))) return loop;
  return null;
}
