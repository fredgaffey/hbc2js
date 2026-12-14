// docs/design-async-recovery.md (approach B, chosen): the v>=97 async group.
// At v98/v99 hermesc lowers the generator an async function wraps
// (LowerGeneratorFunction), so the factory `yield-recovery` hands this rung is
// the spec 37 floor shell `function* F(p) { <slots>; function body(a, v)
// {...}; <role inits>; return yield* __hbc_makeGeneratorLowered(body); }`.
// This module rebuilds it with spec 37's pure analysis + rebuild
// (`gen-lowered/analyse.ts`, `gen-lowered/rebuild.ts`, not a registered rung)
// and returns the `async function` body with each `yield` an `await`.
//
// Pure. `null` = not a lowered shell (the caller's v<=96 path applies); a
// refusal = a lowered shell this prototype will not recover (the caller keeps
// the BUGS export-boot L1 async shell, correct by construction).
import type { Expr, Stmt } from "../ast.ts";
import { walk } from "../ast.ts";
import { analyseLowered, findLoweredBody, isRefusal } from "../gen-lowered/analyse.ts";
import { rebuildLowered } from "../gen-lowered/rebuild.ts";

type FuncStmt = Stmt & { readonly k: "func" };

export type LoweredRefusal =
  | "lowered-params" // AR-L1
  | "lowered-prologue" // AR-L2
  | "lowered-closure" // AR-L3
  | "lowered-frame" // AR-L4
  | "lowered-rebuild" // AR-L5 (spec 37 refusal, reason in detail)
  | "lowered-residue" // AR-L6
  | "lowered-handler"; // AR-L7

export interface LoweredRecovered {
  readonly ok: true;
  /** The `async function` body before `yield` -> `await`: directives,
   *  the locals declaration, the rebuilt statements. */
  readonly body: readonly Stmt[];
  readonly params: FuncStmt["params"];
}
export interface LoweredRefused {
  readonly ok: false;
  readonly reason: LoweredRefusal;
  readonly detail: string;
}

const no = (reason: LoweredRefusal, detail: string): LoweredRefused => ({ ok: false, reason, detail });
const lit = (e: Expr): boolean => e.k === "lit";

/** Every node of `stmts`, nested functions included (an over-approximation:
 *  a hit inside a nested function only ever refuses). */
function anyNode(stmts: readonly Stmt[], pe: (e: Expr) => boolean, ps: (s: Stmt) => boolean = () => false): boolean {
  let hit = false;
  walk(stmts, { stmt: (s: Stmt) => { if (ps(s)) hit = true; }, expr: (e: Expr) => { if (pe(e)) hit = true; } });
  return hit;
}

export function recoverLowered(stub: FuncStmt, factory: FuncStmt): LoweredRecovered | LoweredRefused | null {
  const lowered = findLoweredBody(factory);
  if (isRefusal(lowered)) return null;

  // AR-L1: the driver applies the factory to the stub's own arguments, so the
  // factory's parameters ARE the async function's: same count (Function
  // .length), simple, and the stub's own parameter names unused by the stub.
  if (factory.params.length !== stub.params.length) return no("lowered-params", `factory has ${factory.params.length} params, stub ${stub.params.length}`);
  if (factory.params.some((p) => p.init !== undefined || p.rest === true)) return no("lowered-params", "a default or rest parameter in the factory");

  const g = analyseLowered(factory, { keepHandlerWrites: true });
  if (isRefusal(g)) return no("lowered-rebuild", `analyse: ${g.refused}: ${g.detail}`);
  const roles = new Set([g.slots.status, g.slots.index, g.slots.handler, g.slots.thrown].filter((x): x is string => x !== null));

  // AR-L2: the factory's own statements are declarations, the body, the role
  // slot initialisation (`let r0 = 0; status = r0; index = r0;`) and the
  // shell's return -- nothing that could run user code or write a user slot.
  const declared = new Set<string>();
  const regs = new Set<string>();
  const directives: Stmt[] = [];
  for (const s of factory.body) {
    if (s === lowered || s.k === "comment") continue;
    if (s.k === "directive") { directives.push(s); continue; }
    if (s.k === "decl") { s.names.forEach((n) => declared.add(n)); continue; }
    if (s === factory.body[factory.body.length - 1] && s.k === "return") continue;
    if (s.k === "init" && lit(s.value) && !roles.has(s.name)) { regs.add(s.name); continue; }
    if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") {
      const v = s.expr.value;
      const t = s.expr.target.name;
      if ((roles.has(t) || regs.has(t)) && (lit(v) || (v.k === "ident" && regs.has(v.name)))) continue;
    }
    return no("lowered-prologue", `factory statement ${s.k} is not a role-slot initialisation`);
  }

  // AR-L3 (prototype scope): no closure anywhere in the lowered body. A
  // closure there captures env slots this rung turns into locals and may be
  // hoisted differently once the protocol is gone.
  if (anyNode(lowered.body, (e) => e.k === "func" || e.k === "class", (s) => s.k === "func" || s.k === "classdecl" || s.k === "iife" || s.k === "raw")) {
    return no("lowered-closure", "the lowered body creates a closure");
  }

  const rebuilt = rebuildLowered(g, { asyncHandlers: true });
  // AR-L7: a source try around an await (a handler slot) whose
  // try/catch/finally structure the rebuild could not prove.
  if (isRefusal(rebuilt)) return no(g.slots.handler !== null ? "lowered-handler" : "lowered-rebuild", `rebuild: ${rebuilt.refused}: ${rebuilt.detail}`);

  // AR-L4 (C7): `this`/`arguments` in the rebuilt body would denote the async
  // function's own, not the body frame's (action/value) ones.
  if (anyNode(rebuilt, (e) => e.k === "this" || e.k === "argumentsObject", (s) => s.k === "raw")) return no("lowered-frame", "the rebuilt body reads this/arguments");

  // AR-L6: no protocol name survives (role slots, the body function, its
  // action/value parameters), every yield is a plain one, and every `_eN_K`
  // env slot read is declared by the factory or is one of its parameters.
  const params = new Set(factory.params.map((p) => p.name));
  const banned = new Set<string>([...roles, lowered.name, ...lowered.params.map((p) => p.name)]);
  let residue: string | null = null;
  walk(rebuilt, {
    expr: (e: Expr) => {
      if (e.k === "ident" && banned.has(e.name) && !params.has(e.name)) residue ??= `protocol name ${e.name}`;
      if (e.k === "ident" && /^_e\d+_\d+$/.test(e.name) && !declared.has(e.name) && !params.has(e.name)) residue ??= `undeclared env slot ${e.name}`;
      if (e.k === "yield" && (e.delegate || e.arg === null)) residue ??= "a delegating or argument-less yield";
      if (e.k === "await") residue ??= "an await already in the body";
    },
  });
  if (residue !== null) return no("lowered-residue", residue);

  const locals = [...declared].filter((n) => !roles.has(n) && !params.has(n));
  const decl: Stmt[] = locals.length > 0 ? [{ k: "decl", kind: "let", names: locals }] : [];
  const stubDirectives = stub.body.filter((s) => s.k === "directive");
  return { ok: true, params: factory.params, body: [...(stubDirectives.length > 0 ? stubDirectives : directives), ...decl, ...rebuilt] };
}
