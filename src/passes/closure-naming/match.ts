// closure-naming matcher -- docs/specs/passes/36-closure-naming.md section 3.
//
// Runs on the env OWNER's whole body. Stage B is bottom-up (src/emit/index.ts
// emits a function's children before running its passes), so the owner's
// body already contains every nested closure's final text: every function
// that can touch the slot is under this one list, and the rename is applied
// to all of them in one rewrite -- the one place a per-slot choice can be
// made once and applied everywhere. The module-level half (one store, made
// by the owner, of a named closure; no copies/factories/unresolved
// accesses) is `ModuleView.closureSlotNames` (src/analysis/closure-slots.ts).
import type { Expr, Stmt } from "../ast.ts";
import { isSafeIdentifier, walkFrame } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";


export interface ClosureRename {
  readonly slotName: string;
  readonly name: string;
  /** Top-level index of the `slot = name;` store, deleted by the rewrite. */
  readonly storeIndex: number;
}
export interface ClosureNamingSite {
  readonly renames: readonly ClosureRename[];
}
export type ClosureNamingMatch = Match<readonly Stmt[], ClosureNamingSite>;

export type RefuseReason = "no-store" | "no-declaration" | "no-slot-decl" | "read-before-store" | "owner-binding" | "nested-occurrence" | "unsafe-name";

const LOCAL_NAME = /^(_e\d+_\d+|r\d+(_\d+)?|a\d+)$/;

const isStoreOf = (s: Stmt, slot: string): string | null =>
  s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === slot && s.expr.value.k === "ident" ? s.expr.value.name : null;

/** A statement before the store that cannot run any code: so no read of the
 *  slot (in this frame or through a call) can happen before the store. */
function inert(s: Stmt, frameNames: ReadonlySet<string>): boolean {
  if (s.k === "comment" || s.k === "decl" || s.k === "directive" || s.k === "func") return true;
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident") return false;
  const v: Expr = s.expr.value;
  if (v.k === "lit" || v.k === "this" || v.k === "func") return true;
  if (v.k === "ident") return frameNames.has(v.name) || LOCAL_NAME.test(v.name);
  if (v.k === "array") return v.elements.length === 0;
  if (v.k === "object") return v.props.length === 0;
  return false;
}

const RAW = "\u0000raw";
const memo = new WeakMap<object, ReadonlySet<string>>();
/** Every string value under `node` except `text` fields (a literal's source
 *  text, a comment), memoised per node identity: an identifier is always a
 *  whole string value (`name`, `names[i]`, `param`, a pattern's `name`), so
 *  "N occurs nowhere" is `!has(N)` -- conservative (an object key or a node
 *  kind equal to N also refuses). A `raw` node hides its identifiers and
 *  adds the RAW marker, which refuses every name. */
function namesIn(...nodes: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const node of nodes) {
    const hit = typeof node === "object" && node !== null ? memo.get(node) : undefined;
    if (hit !== undefined) {
      for (const n of hit) out.add(n);
      continue;
    }
    const own = new Set<string>();
    JSON.stringify(node, (k, v: unknown) => {
      if (typeof v === "string" && k !== "text") own.add(v);
      if (k === "k" && v === "raw") own.add(RAW);
      return v;
    });
    if (typeof node === "object" && node !== null) memo.set(node, own);
    for (const n of own) out.add(n);
  }
  return out;
}

/** Every candidate's verdict on `body`, in candidate order. */
export function classify(body: readonly Stmt[], ctx: PassContext): readonly ({ readonly ok: true; readonly rename: ClosureRename } | { readonly ok: false; readonly reason: RefuseReason; readonly slotName: string })[] {
  const candidates = ctx.module?.closureSlotNames?.(ctx.functionIndex) ?? [];
  if (candidates.length === 0) return [];
  const topFuncs = new Map<string, number>();
  for (const s of body) if (s.k === "func") topFuncs.set(s.name, (topFuncs.get(s.name) ?? 0) + 1);
  const frameNames = new Set<string>([...topFuncs.keys(), ...(ctx.fnParams?.names ?? [])]);
  for (const s of body) if (s.k === "decl") for (const n of s.names) frameNames.add(n);
  // Lazily: owner-frame bindings/assignments and the text of every
  // outermost nested function (printed once, shared by all candidates).
  let frame: { readonly bound: Map<string, number>; readonly assigned: Map<string, number>; readonly nested: { readonly decl: string | null; readonly names: ReadonlySet<string> }[] } | undefined;
  const frameFacts = (): NonNullable<typeof frame> => {
    if (frame !== undefined) return frame;
    const bound = new Map<string, number>();
    const bind = (n: string): void => void bound.set(n, (bound.get(n) ?? 0) + 1);
    const assigned = new Map<string, number>();
    const assign = (n: string): void => void assigned.set(n, (assigned.get(n) ?? 0) + 1);
    const nested: { decl: string | null; names: ReadonlySet<string> }[] = [];
    const nestedFunc = (f: { readonly name: string | null; readonly params: readonly { readonly name: string }[]; readonly body: readonly Stmt[] }, decl: boolean): void => {
      const names = new Set(namesIn(f.params, f.body));
      if (!decl && f.name !== null) names.add(f.name);
      nested.push({ decl: decl ? f.name : null, names });
    };
    for (const p of ctx.fnParams?.names ?? []) bind(p);
    walkFrame(body, {
      stmt: (s) => {
        if (s.k === "decl") s.names.forEach(bind);
        else if (s.k === "init" || s.k === "classdecl") bind(s.name);
        else if (s.k === "try" && s.param !== null) bind(s.param);
        else if (s.k === "func") (bind(s.name), nestedFunc(s, true));
        else if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident") assign(s.left.name);
      },
      expr: (e) => {
        if (e.k === "assign" && e.target.k === "ident") assign(e.target.name);
        else if (e.k === "func") nestedFunc(e, false);
        else if (e.k === "class") nested.push({ decl: null, names: namesIn(e) });
      },
    });
    return (frame = { bound, assigned, nested });
  };
  return candidates.map((c) => {
    const fail = (reason: RefuseReason) => ({ ok: false as const, reason, slotName: c.slotName });
    if (!isSafeIdentifier(c.name)) return fail("unsafe-name");
    const storeIndex = body.findIndex((s) => isStoreOf(s, c.slotName) !== null);
    if (storeIndex < 0 || isStoreOf(body[storeIndex]!, c.slotName) !== c.name) return fail("no-store");
    if (topFuncs.get(c.name) !== 1) return fail("no-declaration");
    if (!body.some((s) => s.k === "decl" && s.names.includes(c.slotName))) return fail("no-slot-decl");
    for (let i = 0; i < storeIndex; i++) if (!inert(body[i]!, frameNames)) return fail("read-before-store");
    const f = frameFacts();
    // The name's only owner-frame binding is its function declaration, and
    // nothing ever assigns it (otherwise the binding and the slot could differ).
    if (f.bound.get(c.name) !== 1 || f.assigned.has(c.name) || f.assigned.get(c.slotName) !== 1) return fail("owner-binding");
    // No nested body mentions the name at all: no inner binding can capture
    // the renamed reads, and no inner free read changes meaning.
    if (f.nested.some((n) => n.names.has(c.name) || n.names.has(RAW))) return fail("nested-occurrence");
    return { ok: true as const, rename: { slotName: c.slotName, name: c.name, storeIndex } };
  });
}

export function match(list: readonly Stmt[], ctx: PassContext): ClosureNamingMatch | null {
  if (list !== ctx.fnBody || ctx.module?.closureSlotNames === undefined) return null;
  const renames: ClosureRename[] = [];
  for (const r of classify(list, ctx)) {
    if (r.ok) renames.push(r.rename);
    else if (r.reason !== "no-store") ctx.refuse?.(list, `closure-naming:${r.reason}`);
  }
  if (renames.length === 0) return null;
  return { root: list, nodes: [list], data: { renames }, at: { functionIndex: ctx.functionIndex, offset: renames[0]!.storeIndex } };
}
