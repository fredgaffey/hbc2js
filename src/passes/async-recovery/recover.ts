// docs/specs/passes/25-yield-async-recovery.md §3.1/§3.3 — the async spawn
// wrapper. Pure; returns the recovered `async function` or one of §4's named
// R-A refusals.
import type { Expr, Stmt } from "../ast.ts";
import { identUses, mapStmts } from "../ast.ts";
import { recoverLowered } from "./lowered.ts";

export type Refusal = "no-async-site" | "driver-name" | "this-coercion" | "factory-escapes" | "inner-not-recovered" | "yield-not-await" | "driver-result-used";

export interface Recovered {
  readonly ok: true;
  readonly fn: Stmt & { readonly k: "func" };
  /** How many `yield` nodes became an `await` (§5's metric). */
  readonly awaits: number;
}
export interface Refused {
  readonly ok: false;
  readonly reason: Refusal;
  readonly detail: string;
}
export type Recovery = Recovered | Refused;

const no = (reason: Refusal, detail: string): Refused => ({ ok: false, reason, detail });

type FuncStmt = Stmt & { readonly k: "func" };

/** §1.6: resolved *by name*, never by builtin number. `__hbc_b_makeAsyncIterator`
 *  is `src/runtime/helpers.ts`'s alias of the same driver and a different
 *  compiler build can still emit it (P-25). */
const DRIVERS = ["__hbc_b_spawnAsync", "__hbc_b_makeAsyncIterator"];

const isIdent = (e: Expr, name: string): boolean => e.k === "ident" && e.name === name;

function asAssign(s: Stmt): { readonly name: string; readonly value: Expr } | null {
  if (s.k === "init") return { name: s.name, value: s.value };
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident") return null;
  return { name: s.expr.target.name, value: s.expr.value };
}

/**
 * §3.1: the stub's own `this`, as the emitter hands it to the driver. Either
 * the coercion `this === null || this === undefined ? globalThis : Object(this)`
 * (a strict-env or v<=97 `LoadThisNS`) or the bare `this` the non-strict
 * lowering now prints. Anything else is R-A2: an
 * async function's `this` must be the stub's own and no one else's.
 */
function isOwnThis(e: Expr): boolean {
  if (e.k === "this") return true;
  if (e.k !== "cond" || e.else.k !== "call" || e.else.args.length !== 1 || e.else.args[0]!.k !== "this") return false;
  if (!isIdent(e.else.callee, "Object") || !isIdent(e.then, "globalThis")) return false;
  const t = e.test;
  if (t.k !== "logical" || t.op !== "||") return false;
  const nullish = (x: Expr): boolean => x.k === "bin" && x.op === "===" && x.left.k === "this" && x.right.k === "lit" && (x.right.text === "null" || x.right.text === "undefined");
  return nullish(t.left) && nullish(t.right);
}

/**
 * §3.1: the stub's own reified arguments, in either of the two forms the
 * emitter and the pass ladder can hand this rung.
 *
 * 1. `__hbc_arguments(arguments)` -- the raw emitter form (`src/emit/lower.ts`
 *    `ReifyArguments`), which is what this rung saw before spec 23 landed.
 * 2. a bare `arguments` -- the *canonical readable* form spec 23's
 *    `arguments-form` rung rewrites form 1 into.
 *
 * Both are the stub's own `arguments` and nobody else's, exactly as `this`
 * in `isOwnThis` is the stub's own receiver: `arguments` inside the stub can
 * only denote the stub's own arguments object, and `__hbc_arguments` is that
 * same object copied. Accepting only form 1 made this rung lose the whole
 * async idiom on any tree `arguments-form` had already canonicalised, which
 * it always has: the stage-B hook runs per *function*, innermost first
 * (`src/emit/index.ts` runs `opts.astPasses` on each emitted function, and a
 * nested function is emitted before its parent), so `arguments-form` reaches
 * the async stub's own body one whole hook invocation before `async-recovery`
 * -- which matches the stub from its *parent's* body -- ever sees it. Registry
 * order cannot fix that; it only orders passes within one function.
 * docs/BUGS.md 2026-09-05 `arguments-form` vs `async-recovery`.
 */
function isOwnArguments(e: Expr): boolean {
  if (e.k === "argumentsObject") return true;
  return e.k === "call" && isIdent(e.callee, "__hbc_arguments") && e.args.length === 1 && e.args[0]!.k === "argumentsObject";
}

/** The driver call's argument shape, independent of the callee (R-A0/R-A1). */
function driverShaped(args: readonly Expr[], factoryName: string): boolean {
  return args.length === 3 && isIdent(args[0]!, factoryName) && isOwnThis(args[1]!) && isOwnArguments(args[2]!);
}

/** §3.3: every `yield` the previous rung produced becomes an `await`. Nested
 *  closures are opaque -- a `yield` inside one belongs to that function. */
function yieldsToAwaits(body: readonly Stmt[]): { readonly body: readonly Stmt[]; readonly awaits: number } | Refused {
  let awaits = 0;
  let bad: Refused | null = null;
  const out = mapStmts(body, (s) => s, (e) => {
    if (e.k !== "yield") return e;
    // R-A5: never invent an `await` from a `yield` this rung cannot account
    // for. A source-level `async function*` (fixture 30) delegates, and a
    // delegating suspension is not an `await`.
    if (e.delegate || e.arg === null) {
      bad ??= no("yield-not-await", "the recovered body holds a `yield*` or an argument-less `yield`, which is not an await (R-A5)");
      return e;
    }
    awaits++;
    return { k: "await", arg: e.arg };
  });
  return bad ?? { body: out, awaits };
}

/** BUGS export-boot L1 (fixture 395): when the body cannot become `await`s
 *  (R-A4/R-A5: a v>=97 lowered generator, or a refused v<=96 group), the stub
 *  must still BE an async function -- `Object.getPrototypeOf(f)` is
 *  `AsyncFunction.prototype` and the call returns a Promise. The shell keeps
 *  the whole stub (the driver call already ran synchronously at call time,
 *  which an async function body also does up to its first `await`) and only
 *  marks it `async` with `return await <driver>`, so the returned promise
 *  settles with the driver's. Only `__hbc_b_spawnAsync`: an async generator
 *  (`__hbc_b_makeAsyncIterator`) is not an async function. */
function asyncShell(stub: FuncStmt, driver: string): Recovered | null {
  if (driver !== "__hbc_b_spawnAsync") return null;
  const last = stub.body[stub.body.length - 1];
  if (last === undefined || last.k !== "return" || last.arg === null) return null;
  let head = stub.body.slice(0, -1);
  const shell = (body: readonly Stmt[]): Recovered => ({ ok: true, awaits: 0, fn: { k: "func", name: stub.name, params: stub.params, async: true, body } });
  // The driver call is either returned directly or (v84 register form)
  // staged into the register the `return` reads; recover() has already
  // proved the call is the driver's and that register is read only there.
  let call: Expr = last.arg;
  if (call.k === "ident") {
    const name = call.name;
    const j = head.findLastIndex((s) => asAssign(s)?.name === name);
    const staged = j >= 0 ? asAssign(head[j]!)!.value : null;
    if (staged !== null && staged.k === "call") {
      call = staged;
      head = [...head.slice(0, j), ...head.slice(j + 1)];
    }
  }
  if (call.k !== "call") return shell([...head, { k: "return", arg: { k: "await", arg: last.arg } }]);
  // hunt11-1214 (fixture 1100): `return await <driver promise>` settles the
  // shell one microtask after the driver, so a throw or a value before the
  // first await landed a tick late. The shell steps the generator itself and
  // awaits each yielded value, which is exactly the source's own schedule.
  const d: Expr = { k: "ident", name: "__hbc_d" };
  const method = (name: string, args: readonly Expr[]): Expr => ({ k: "call", callee: { k: "member", obj: d, prop: { k: "lit", text: name }, computed: false }, args });
  const field = (name: string): Expr => ({ k: "member", obj: d, prop: { k: "lit", text: name }, computed: false });
  return shell([
    ...head,
    { k: "init", kind: "const", name: "__hbc_d", value: { ...call, callee: { k: "member", obj: call.callee, prop: { k: "lit", text: "drive" }, computed: false } } },
    {
      k: "while",
      label: null,
      test: { k: "unary", op: "!", arg: field("done") },
      body: [{ k: "try", block: [{ k: "expr", expr: method("next", [{ k: "await", arg: field("value") }]) }], param: "__hbc_e", handler: [{ k: "expr", expr: method("throw", [{ k: "ident", name: "__hbc_e" }]) }] }],
    },
    { k: "return", arg: method("result", []) },
  ]);
}

/**
 * `stub` is the `k:"func"` statement holding the whole async group: the
 * `generator: true` factory `yield-recovery` produced, the pure register moves
 * that stage the driver call, that call, and its `return`.
 */
export function recover(stub: FuncStmt): Recovery {
  if (stub.async === true) return no("no-async-site", "already recovered");
  const body = stub.body.filter((s) => s.k !== "comment");
  const factories = body.filter((s): s is FuncStmt => s.k === "func");
  if (factories.length !== 1) return no("no-async-site", "the stub declares no single factory");
  const factory = factories[0]!;
  // A stub `"use strict"` directive is dropped here: the recovered body is the
  // factory's, which carries the same source function's directive itself.
  const rest = body.filter((s) => s !== factory && s.k !== "decl" && s.k !== "directive");
  const ret = rest[rest.length - 1];
  if (ret === undefined || ret.k !== "return" || ret.arg === null) return no("no-async-site", "the stub does not return the driver's result");
  // Resolve register moves: every statement before the `return` must be an
  // assignment of a pure value to a register (§3.1's "modulo pure register moves").
  const values = new Map<string, Expr>();
  const resolve = (e: Expr): Expr => (e.k === "ident" && values.has(e.name) ? values.get(e.name)! : e);
  let driverCall: Expr | null = null;
  for (const s of rest.slice(0, rest.length - 1)) {
    const a = asAssign(s);
    if (a === null) return no("no-async-site", "the stub holds a statement that is not a register move");
    values.set(a.name, resolve(a.value));
  }
  if (isIdent(ret.arg, "") || ret.arg.k !== "ident") driverCall = ret.arg;
  else driverCall = values.get(ret.arg.name) ?? ret.arg;
  if (driverCall === null || driverCall.k !== "call") return no("no-async-site", "no driver call in the stub");
  // R-A6: the result of the driver call is returned and nothing else is done
  // with it -- it is the value of the last assignment the `return` reads.
  const callee = resolve(driverCall.callee);
  if (callee.k !== "ident" || !DRIVERS.includes(callee.name)) {
    // R-A0 vs R-A1 (async-1130): a stub with one nested function that returns
    // a call is everywhere -- `setTimeout(fn, 0)`, `cb(fn)`, a refused
    // generator stub's `__hbc_makeGenerator(...)` -- and none of it is an
    // async site. R-A1 is reserved for a call that has the driver's whole
    // d(factory, ownThis, ownArgs) shape under a callee this rung will not
    // trust; any other `__hbc_` callee is an emitter helper of known meaning.
    const emitterHelper = callee.k === "ident" && callee.name.startsWith("__hbc_");
    if (emitterHelper || !driverShaped(driverCall.args.map(resolve), factory.name)) return no("no-async-site", "the stub returns a call that is not the async driver's d(factory, this, arguments) (R-A0)");
    return no("driver-name", "the call has the driver's d(factory, this, arguments) shape but the called value is not __hbc_b_spawnAsync/__hbc_b_makeAsyncIterator resolved by name (R-A1)");
  }
  if (driverCall.args.length !== 3) return no("driver-name", `the driver call has ${driverCall.args.length} arguments, not d(factory, thisArg, args) (R-A1)`);
  const [aFactory, aThis, aArgs] = driverCall.args.map(resolve) as [Expr, Expr, Expr];
  if (!isIdent(aFactory, factory.name)) return no("driver-name", "the driver's first argument is not the group's factory (R-A1)");
  if (!isOwnThis(aThis)) return no("this-coercion", "the driver's second argument is not the stub's own `this` (R-A2)");
  if (!isOwnArguments(aArgs)) return no("this-coercion", "the driver's third argument is not the stub's own arguments (bare `arguments` or __hbc_arguments(arguments)) (R-A2)");
  // R-A3: the factory escapes nowhere else.
  const uses = identUses(body.filter((s) => s !== factory), factory.name);
  if (uses.reads + uses.writes + uses.nested !== 1) return no("factory-escapes", `the factory is referenced ${uses.reads + uses.writes + uses.nested} times outside its own declaration, not once (R-A3)`);
  // R-A4: until `gen-lowered` (catalogue row 18) lands, a v>=97 factory is
  // still `__hbc_makeGeneratorLowered(...)` and `yield-recovery` never ran.
  // This is the refusal that makes registering this rung early safe, and it is
  // the dominant reason in the histogram at 98/99.
  if (factory.generator !== true) return asyncShell(stub, callee.name) ?? no("inner-not-recovered", "the factory is not a recovered `function*` (R-A4: yield-recovery refused it, or it is still __hbc_makeGeneratorLowered at v>=97)");
  // v>=97 (docs/design-async-recovery.md): the factory is the spec 37 floor
  // shell around a lowered state machine; rebuild it, else keep the shell.
  const lowered = recoverLowered(stub, factory);
  if (lowered !== null) {
    if (!lowered.ok) return asyncShell(stub, callee.name) ?? no("inner-not-recovered", `${lowered.reason}: ${lowered.detail}`);
    if (callee.name !== "__hbc_b_spawnAsync") return no("yield-not-await", "a lowered async generator (makeAsyncIterator) is not an async function");
    const conv = yieldsToAwaits(lowered.body);
    if ("ok" in conv) return asyncShell(stub, callee.name) ?? conv;
    const cs = stub.body.filter((s) => s.k === "comment");
    return { ok: true, awaits: conv.awaits, fn: { k: "func", name: stub.name, params: lowered.params, async: true, body: [...cs, ...conv.body] } };
  }
  const converted = yieldsToAwaits(factory.body);
  if ("ok" in converted) return asyncShell(stub, callee.name) ?? converted;
  const comments = stub.body.filter((s) => s.k === "comment");
  return { ok: true, awaits: converted.awaits, fn: { k: "func", name: stub.name, params: stub.params, async: true, body: [...comments, ...converted.body] } };
}
