// gen-lowered (docs/specs/passes/37-gen-lowered.md section 3, steps 1-2): the
// pure analysis of a v>=97 lowered generator over the stage-B AST. Not a
// registered pass yet (an `unregistered gen-lowered` line in tests/gate/passes/pass-order.expected).
//
// Step 1 finds the generator's env slots by ROLE (never by index):
//   status  — the slot compared to 2 in the S2 re-entrancy trap;
//   index   — the first slot read after `status = 2` on the way into the
//             S4 dispatch;
//   thrown  — the slot the S8 catch-all landing stores `__exc` into;
//   handler — the slot the landing compares to 0.
// Step 2 builds the arm graph by symbolic execution of the body, once per
// (resume state k, action a in {next=0, throw=1, return=2}): registers and
// role slots hold abstract values (small numbers, the action, the sent value,
// the caught exception); protocol tests (`k === idx`, `action === 1`, the
// `__pc` range guards, `switch (idx)`) fold to constants, so the === chain and
// the raised switch are handled by the same code; a non-protocol test forks.
// Every path ends in an exit: a suspension (`index = j; status = 1; return
// {value: v, done: false}`), a completion (`done: true`), a throw, or a
// re-dispatch through the landing's `while (true)` (`index = <state of the
// active handler>; continue`). States are explored from 0 along suspension
// and re-dispatch edges.
import { childLists } from "../ast.ts";
import type { Expr, Stmt } from "../ast.ts";

export type RefusalReason = "no-provenance" | "protocol-shape" | "role-slot-escape" | "loop-shape" | "path-limit" | "handler-ambiguous" | "not-straight-line" | "frame-escape";
export interface GenRefusal {
  readonly refused: RefusalReason;
  readonly detail: string;
}
export const isRefusal = (r: unknown): r is GenRefusal => typeof r === "object" && r !== null && "refused" in r;

export interface GenSlots {
  readonly status: string;
  readonly index: string;
  readonly handler: string | null;
  readonly thrown: string | null;
  /** The body's first parameter (the action) when it declares one, else
   *  null (the body reads `arguments[0]`). */
  readonly actionParam: string | null;
}

export type Exit =
  /** `value` is the result object's operand as written; `source` is the
   *  right-hand side of its last assignment on the path when it is a
   *  register (else `value` itself). */
  | { readonly k: "suspend"; readonly to: number; readonly value: Expr; readonly source: Expr }
  | { readonly k: "complete"; readonly value: Expr }
  /** `sent`: the thrown value is the sent value (abstractly, through any
   *  catch/rethrow of the emitted trys), i.e. an S5 throw branch. */
  | { readonly k: "throw"; readonly arg: Expr; readonly sent: boolean; readonly origin: ThrowOrigin | null }
  /** Back to the dispatch through the landing (S8): `to` is the index
   *  written; `handler` is the handler-slot value the path assumed or wrote
   *  (`"other"`: none of the values the landing compares against). */
  /** `sent`: the exception the landing caught is the sent value; `origin`:
   *  its first traced `throw` on the path (null: none). */
  | { readonly k: "redispatch"; readonly to: number; readonly handler: number | "other" | null; readonly sent?: boolean; readonly origin?: ThrowOrigin | null };

/** The first `throw` of an exception that a path ends by throwing (through
 *  any catch/rethrow of the emitted trys): its operand as written and the
 *  index in the full trace (`pre` then `trace`) at which it ran. */
export interface ThrowOrigin {
  readonly arg: Expr;
  readonly at: number;
}
/** A non-protocol fork the path took: `at` is the index in the full trace
 *  (`pre` then `trace`) at which the test ran; `multi` marks a switch
 *  dispatch (a fork with more than two sides). */
export interface Cond {
  readonly test: Expr;
  readonly taken: boolean;
  readonly at: number;
  readonly multi?: true;
}

export interface ArmPath {
  /** Statements executed after the dispatch read of the index slot, in
   *  order, excluding `__pc` writes and role-slot writes (those are
   *  `events`). A non-protocol `if` taken one way appears as `conds`. */
  readonly trace: readonly Stmt[];
  /** The statements before the dispatch read of the index slot (S2-S4
   *  entry: register constants, status mirrors, the action/value reads). */
  readonly pre: readonly Stmt[];
  readonly conds: readonly Cond[];
  /** `at`: the index in the full trace (`pre` then `trace`) at which the
   *  write ran. */
  readonly events: readonly { readonly slot: string; readonly value: number | null; readonly at?: number }[];
  readonly exit: Exit;
}

export interface Arm {
  readonly state: number;
  /** True when the throw/return actions take a different path from next:
   *  the arm has an S5 prologue (a resume state); false for a handler body
   *  (catch/finally state) that ignores the action. */
  readonly prologue: boolean;
  /** The handler-slot value on entry to this state (forward dataflow from
   *  the stub's initial value along suspension and re-dispatch edges);
   *  null when the body has no handler slot. */
  readonly entryHandler: number | null;
  readonly paths: { readonly next: readonly ArmPath[]; readonly throw: readonly ArmPath[]; readonly return: readonly ArmPath[] };
}

export interface ArmGraph {
  readonly slots: GenSlots;
  readonly body: Extract<Stmt, { k: "func" }>;
  readonly arms: ReadonlyMap<number, Arm>;
  /** `keepHandlerWrites` only: the S8 landing run for each non-zero handler
   *  value the arms write, value -> the dispatch state it re-dispatches to
   *  (absent: the landing did not fold to one constant index). */
  readonly landing?: ReadonlyMap<number, number>;
}

type Func = Extract<Stmt, { k: "func" }>;
const HELPER = "__hbc_makeGeneratorLowered";
const TRAP_MSG = "Generator functions may not be called on executing generators";
const MAX_PATHS = 512;
const MAX_STATES = 256;

class Refuse extends Error {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason, detail: string) {
    super(detail);
    this.reason = reason;
  }
}
const refuse = (reason: RefusalReason, detail: string): never => {
  throw new Refuse(reason, detail);
};

// ---------------------------------------------------------------- provenance

/** C1: the stub is a `function*` whose last statement is the emitter's
 *  `return yield* __hbc_makeGeneratorLowered(<name>)` and `<name>` is a
 *  function declared directly in the stub. */
export function findLoweredBody(stub: Stmt): Func | GenRefusal {
  if (stub.k !== "func" || stub.generator !== true) return { refused: "no-provenance", detail: "not a function* stub" };
  const last = stub.body[stub.body.length - 1];
  const y = last?.k === "return" ? last.arg : null;
  const c = y?.k === "yield" && y.delegate ? y.arg : null;
  if (c?.k !== "call" || c.callee.k !== "ident" || c.callee.name !== HELPER || c.args.length !== 1 || c.args[0]!.k !== "ident") {
    return { refused: "no-provenance", detail: `no return yield* ${HELPER}(fn) shell` };
  }
  const name = c.args[0].name;
  const body = stub.body.find((s): s is Func => s.k === "func" && s.name === name);
  return body ?? { refused: "no-provenance", detail: `${name} is not declared in the stub` };
}

/** `keepHandlerWrites` (the async rebuild, docs/design-async-recovery.md
 *  section 7): handler-slot writes also stay in the trace at their position,
 *  so a rebuild can place the source `try` boundaries, and every state the
 *  S8 landing maps a written handler value to is explored. */
export function analyseLowered(s: Stmt, opts?: { readonly skipProvenance?: boolean; readonly keepHandlerWrites?: boolean }): ArmGraph | GenRefusal {
  try {
    let body: Func;
    if (opts?.skipProvenance) {
      if (s.k !== "func") return { refused: "no-provenance", detail: "not a function" };
      body = s;
    } else {
      const b = findLoweredBody(s);
      if (isRefusal(b)) return b;
      body = b;
    }
    const found = findSlots(body);
    const { arms, landing } = buildArms(body, found, opts?.skipProvenance ? 0 : stubInitial(s, found.slots.handler), opts?.keepHandlerWrites === true);
    return { slots: found.slots, body, arms, ...(landing ? { landing } : {}) };
  } catch (e) {
    if (e instanceof Refuse) return { refused: e.reason, detail: e.message };
    throw e;
  }
}

/** The handler slot's initial value, from the stub's straight-line writes
 *  (`r0 = 0; _eX_h = r0;`); hermesc always writes 0. */
function stubInitial(stub: Stmt, handler: string | null): number {
  if (handler === null || stub.k !== "func") return 0;
  const regs = new Map<string, number>();
  let v: number | null = null;
  for (const s of stub.body) {
    const t = assignTarget(s);
    if (!t) continue;
    const n = t.value.k === "lit" ? litNum(t.value.text) : t.value.k === "ident" ? (regs.get(t.value.name) ?? null) : null;
    if (t.name === handler) v = n;
    else if (n !== null) regs.set(t.name, n);
  }
  if (v === null) refuse("protocol-shape", `S1: the stub does not initialise the handler slot ${handler} to a constant`);
  return v as number;
}

// ------------------------------------------------------------ abstract values

type AV =
  | { readonly t: "num"; readonly v: number }
  | { readonly t: "action" }
  | { readonly t: "value" }
  | { readonly t: "exc"; readonly of: AV }
  /** The unknown content of a slot read before anything on the path wrote it. */
  | { readonly t: "slot"; readonly name: string }
  | { readonly t: "obj"; readonly value: Expr; readonly done: boolean }
  | { readonly t: "other" };
const OTHER: AV = { t: "other" };
const num = (v: number): AV => ({ t: "num", v });

const isSlotName = (n: string): boolean => /^_e\d+_\d+$/.test(n);

interface Ctx {
  readonly actionParam: string | null;
  readonly valueParam: string | null;
  /** Fixed action in a scenario; null while finding slots. */
  readonly action: number | null;
  readonly roles: ReadonlySet<string>;
  readonly index: string | null;
  readonly handler: string | null;
  readonly dispatchLoop: Stmt | null;
  readonly keepHandlerWrites?: boolean;
}

class St {
  regs = new Map<string, AV>();
  slots = new Map<string, AV>();
  trace: Stmt[] = [];
  conds: Cond[] = [];
  excOrigin: ThrowOrigin | null = null;
  events: { slot: string; value: number | null; at: number }[] = [];
  armStart = 0;
  handlerNot: number[] = [];
  clone(): St {
    const c = new St();
    c.regs = new Map(this.regs);
    c.slots = new Map(this.slots);
    c.trace = [...this.trace];
    c.conds = [...this.conds];
    c.events = [...this.events];
    c.armStart = this.armStart;
    c.excOrigin = this.excOrigin;
    c.handlerNot = [...this.handlerNot];
    return c;
  }
}

function litNum(text: string): number | null {
  return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : null;
}

function evalE(e: Expr, st: St, cx: Ctx): AV {
  switch (e.k) {
    case "lit": {
      const n = litNum(e.text);
      return n === null ? OTHER : num(n);
    }
    case "ident": {
      const r = st.regs.get(e.name);
      if (r !== undefined) return r;
      if (isSlotName(e.name)) return st.slots.get(e.name) ?? { t: "slot", name: e.name };
      if (e.name === cx.actionParam) return cx.action === null ? { t: "action" } : num(cx.action);
      if (e.name === cx.valueParam) return { t: "value" };
      return OTHER;
    }
    case "member":
      if (e.obj.k === "argumentsObject" && e.computed && e.prop.k === "lit") {
        if (e.prop.text === "0") return cx.action === null ? { t: "action" } : num(cx.action);
        if (e.prop.text === "1") return { t: "value" };
      }
      return OTHER;
    case "object": {
      const v = e.props.find((p) => !("k" in p) && !p.computed && p.key === "value");
      const d = e.props.find((p) => !("k" in p) && !p.computed && p.key === "done");
      if (e.props.length === 2 && v && d && !("k" in v) && !("k" in d) && d.value.k === "lit" && (d.value.text === "true" || d.value.text === "false")) {
        return { t: "obj", value: v.value, done: d.value.text === "true" };
      }
      return OTHER;
    }
    default:
      return OTHER;
  }
}

const sameAV = (a: AV, b: AV): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Fold a test to true/false, or null when it depends on user values. */
function evalTest(e: Expr, st: St, cx: Ctx): boolean | null {
  if (e.k === "unary" && e.op === "!") {
    const t = evalTest(e.arg, st, cx);
    return t === null ? null : !t;
  }
  if (e.k === "logical" && e.op !== "??") {
    const l = evalTest(e.left, st, cx);
    const r = evalTest(e.right, st, cx);
    if (e.op === "&&") return l === false || r === false ? false : l === true && r === true ? true : null;
    return l === true || r === true ? true : l === false && r === false ? false : null;
  }
  if (e.k === "lit") return e.text === "true" ? true : e.text === "false" ? false : null;
  if (e.k !== "bin") return null;
  const a = evalE(e.left, st, cx);
  const b = evalE(e.right, st, cx);
  if (a.t === "num" && b.t === "num") {
    switch (e.op) {
      case "===":
      case "==":
        return a.v === b.v;
      case "!==":
      case "!=":
        return a.v !== b.v;
      case "<":
        return a.v < b.v;
      case "<=":
        return a.v <= b.v;
      case ">":
        return a.v > b.v;
      case ">=":
        return a.v >= b.v;
      default:
        return null;
    }
  }
  return null;
}

/** On a forked `X === n` over the unknown handler slot, record the
 *  assumption in each branch so the landing's later tests fold. */
function refine(test: Expr, st: St, cx: Ctx, taken: boolean): void {
  if (cx.handler === null || test.k !== "bin" || (test.op !== "===" && test.op !== "==")) return;
  const a = evalE(test.left, st, cx);
  const b = evalE(test.right, st, cx);
  const [s, n] = a.t === "slot" && b.t === "num" ? [a, b] : b.t === "slot" && a.t === "num" ? [b, a] : [null, null];
  if (s === null || n === null || s.name !== cx.handler) return;
  if (!taken) {
    st.handlerNot.push(n.v);
    return;
  }
  st.slots.set(s.name, n);
  for (const [r, v] of st.regs) if (sameAV(v, s)) st.regs.set(r, n);
}

// ------------------------------------------------------------- tree helpers

function someStmt(list: readonly Stmt[], f: (s: Stmt) => boolean): boolean {
  for (const s of list) {
    if (f(s)) return true;
    for (const sub of childLists(s)) if (someStmt(sub, f)) return true;
  }
  return false;
}

function someExpr(e: Expr, f: (e: Expr) => boolean): boolean {
  if (f(e)) return true;
  for (const v of Object.values(e)) {
    if (v && typeof v === "object") {
      if (Array.isArray(v)) {
        for (const x of v) if (x && typeof x === "object" && "k" in x && someExpr(x as Expr, f)) return true;
        for (const x of v) if (x && typeof x === "object" && !("k" in x) && "value" in x && someExpr((x as { value: Expr }).value, f)) return true;
      } else if ("k" in v && someExpr(v as Expr, f)) return true;
    }
  }
  return false;
}

function stmtExprs(s: Stmt): Expr[] {
  switch (s.k) {
    case "expr":
      return [s.expr];
    case "init":
      return [s.value];
    case "if":
    case "do-while":
      return [s.test];
    case "while":
      return s.test ? [s.test] : [];
    case "return":
      return s.arg ? [s.arg] : [];
    case "throw":
      return [s.arg];
    case "switch":
      return [s.disc, ...s.cases.flatMap((c) => (c.test ? [c.test] : []))];
    case "for":
      return [...(s.init ? [s.init] : []), s.test, ...(s.update ? [s.update] : [])];
    case "for-in":
    case "for-of":
      return [s.left, s.right];
    default:
      return [];
  }
}

/** Assignment target name of a leaf statement, if any. */
function assignTarget(s: Stmt): { name: string; value: Expr } | null {
  if (s.k === "init") return { name: s.name, value: s.value };
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") return { name: s.expr.target.name, value: s.expr.value };
  return null;
}

// ------------------------------------------------------------------ step 1

interface Found {
  readonly slots: GenSlots;
  readonly cx: Ctx;
}

/** Step 1 (section 3): the four role slots of a lowered body. */
export function findSlots(body: Func): Found {
  const actionParam = body.params[0]?.name ?? null;
  const valueParam = body.params[1]?.name ?? null;
  const cx0: Ctx = { actionParam, valueParam, action: null, roles: new Set(), index: null, handler: null, dispatchLoop: null };
  const st = new St();
  let status: string | null = null;
  let completed = false;
  let i = 0;
  for (; i < body.body.length; i++) {
    const s = body.body[i]!;
    if (s.k === "if" && s.test.k === "bin" && s.test.op === "===") {
      const a = evalE(s.test.left, st, cx0);
      const b = evalE(s.test.right, st, cx0);
      const pair = a.t === "slot" && b.t === "num" ? ([a, b] as const) : b.t === "slot" && a.t === "num" ? ([b, a] as const) : null;
      if (status === null && pair && pair[1].v === 2) {
        // The message is a literal argument, or a register the trap block
        // loads with it first (905 guard at v99: `r10 = "..."; throwTypeError(r10)`).
        const lits = new Map<string, string>();
        for (const x of s.then) {
          const t = assignTarget(x);
          if (t && t.value.k === "lit") lits.set(t.name, t.value.text);
        }
        const msg = (a: Expr | undefined): string => (a?.k === "lit" ? a.text : a?.k === "ident" ? (lits.get(a.name) ?? "") : "");
        const trap = someStmt(s.then, (x) =>
          stmtExprs(x).some((e) => someExpr(e, (y) => y.k === "call" && y.callee.k === "ident" && y.callee.name === "__hbc_b_throwTypeError" && msg(y.args[0]).includes(TRAP_MSG))),
        );
        if (!trap) refuse("protocol-shape", "S2: the status === 2 test does not throw the emitter's re-entrancy TypeError");
        status = pair[0].name;
        continue;
      }
      if (status !== null && pair && pair[0].name === status && pair[1].v === 3) {
        completed = true;
        i++;
        break;
      }
    }
    if (s.k === "if" || s.k === "labeled" || s.k === "try" || s.k === "while" || s.k === "switch") break;
    const t = assignTarget(s);
    if (t) st.regs.set(t.name, evalE(t.value, st, cx0));
  }
  if (status === null) refuse("protocol-shape", "S2: no re-entrancy trap (status === 2 -> __hbc_b_throwTypeError)");
  if (!completed) refuse("protocol-shape", "S3: no completed-state block (status === 3)");
  const statusSlot = status as string;

  // Walk forward (descending into labeled / try blocks / while (true), never
  // into branches) to `status = 2` and the next slot read: the index slot.
  let index: string | null = null;
  let seenRunning = false;
  let dispatchLabel: { list: readonly Stmt[]; at: number } | null = null;
  let dispatchLoop: Stmt | null = null;
  const stack: { s: Stmt; list: readonly Stmt[]; at: number }[] = [];
  const walk = (list: readonly Stmt[], from: number): boolean => {
    for (let j = from; j < list.length; j++) {
      const s = list[j]!;
      const t = assignTarget(s);
      if (t) {
        const v = evalE(t.value, st, cx0);
        if (t.name === statusSlot && v.t === "num" && v.v === 2) seenRunning = true;
        else if (seenRunning && t.value.k === "ident" && isSlotName(t.value.name) && t.value.name !== statusSlot) {
          index = t.value.name;
          const lab = stack.find((f) => f.s.k === "labeled");
          if (lab) dispatchLabel = { list: lab.list, at: lab.at };
          dispatchLoop = stack.find((f) => f.s.k === "while" && f.s.test === undefined)?.s ?? null;
          return true;
        }
        if (!isSlotName(t.name)) st.regs.set(t.name, v);
        continue;
      }
      const inner = s.k === "labeled" ? s.body : s.k === "try" ? s.block : s.k === "while" && s.test === undefined ? s.body : null;
      if (inner) {
        stack.push({ s, list, at: j });
        if (walk(inner, 0)) return true;
        stack.pop();
        return false;
      }
      if (s.k === "if" || s.k === "switch" || s.k === "return" || s.k === "throw") return false;
    }
    return false;
  };
  walk(body.body, i);
  if (index === null) refuse("protocol-shape", "S4: no index-slot read after status = 2");
  const indexSlot = index as unknown as string;

  // S8: the landing after the dispatch label.
  let thrown: string | null = null;
  let handler: string | null = null;
  const dl = dispatchLabel as { list: readonly Stmt[]; at: number } | null;
  if (dl) {
    const lst = new St();
    lst.regs = new Map(st.regs);
    lst.regs.set("__exc", { t: "exc", of: OTHER });
    for (const s of dl.list.slice(dl.at + 1)) {
      const t = assignTarget(s);
      if (t) {
        const v = evalE(t.value, lst, cx0);
        if (isSlotName(t.name)) {
          if (v.t === "exc") thrown = t.name;
        } else lst.regs.set(t.name, t.value.k === "ident" && isSlotName(t.value.name) ? { t: "slot", name: t.value.name } : v);
        continue;
      }
      if (s.k === "if" && s.test.k === "bin" && s.test.op === "===") {
        const a = evalE(s.test.left, lst, cx0);
        const b = evalE(s.test.right, lst, cx0);
        const sl = a.t === "slot" && b.t === "num" && b.v === 0 ? a : b.t === "slot" && a.t === "num" && a.v === 0 ? b : null;
        if (sl && sl.name !== statusSlot && sl.name !== indexSlot && sl.name !== thrown) handler = sl.name;
        break;
      }
      if (s.k !== "decl") break;
    }
  }
  // A handler without a thrown slot is legal: a `finally` that overrides the
  // completion never reads the exception (901 `override`).
  if (handler === null && thrown !== null) refuse("protocol-shape", `S8: thrown slot ${thrown} without a handler slot`);
  const slots: GenSlots = { status: statusSlot, index: indexSlot, handler, thrown, actionParam };
  const roles = new Set([statusSlot, indexSlot, ...(handler ? [handler] : []), ...(thrown ? [thrown] : [])]);
  return { slots, cx: { ...cx0, roles, index: indexSlot, handler, dispatchLoop } };
}

// ------------------------------------------------------------------ step 2

type Flow =
  | { readonly k: "normal" }
  | { readonly k: "break"; readonly label: string | null }
  | { readonly k: "continue"; readonly label: string | null }
  | { readonly k: "return"; readonly av: AV; readonly arg: Expr | null }
  | { readonly k: "throw"; readonly av: AV; readonly arg: Expr; readonly origin: ThrowOrigin | null }
  | { readonly k: "redispatch" };
interface Path {
  readonly st: St;
  readonly flow: Flow;
}
const NORMAL: Flow = { k: "normal" };

function buildArms(body: Func, found: Found, initialHandler: number, keepHandlerWrites = false): { arms: Map<number, Arm>; landing: Map<number, number> | null } {
  const arms = new Map<number, Arm>();
  const hasHandler = found.slots.handler !== null;
  const entry = new Map<number, number | null>([[0, hasHandler ? initialHandler : null]]);
  const todo = [0];
  const reach = (j: number, h: number | null, from: number): void => {
    const prev = entry.get(j);
    if (prev === undefined) {
      entry.set(j, h);
      todo.push(j);
    } else if (prev !== h) refuse("handler-ambiguous", `state ${j} entered with handler ${prev} and ${h} (from ${from})`);
  };
  let landing: Map<number, number> | null = null;
  for (;;) {
    while (todo.length > 0) {
    const k = todo.shift()!;
    if (arms.has(k)) continue;
    if (arms.size >= MAX_STATES) refuse("path-limit", "too many states");
    const h = entry.get(k) ?? null;
    const run = (a: number): ArmPath[] => scenario(body, found, k, a, h, keepHandlerWrites);
    const paths = { next: run(0), throw: run(1), return: run(2) };
    const prologue = JSON.stringify(paths.next.map((p) => p.exit)) !== JSON.stringify(paths.throw.map((p) => p.exit));
    arms.set(k, { state: k, prologue, entryHandler: h, paths });
    for (const b of [paths.next, paths.throw, paths.return]) {
      for (const p of b) {
        if (p.exit.k !== "suspend" && p.exit.k !== "redispatch") continue;
        const hv = hasHandler ? handlerAfter(p, found.slots.handler!, h) : null;
        reach(p.exit.to, hv, k);
      }
    }
    }
    // Handler mode: a handler state may be reachable only through an
    // exception no traced path throws (an implicit throw inside the try):
    // explore every state the landing maps a written handler value to, with
    // that value (the landing does not write the handler slot).
    if (!keepHandlerWrites || !hasHandler) break;
    landing = landingMap(found, arms);
    for (const [v, j] of landing) if (!entry.has(j)) reach(j, v, -1);
    if (todo.length === 0) break;
  }
  return { arms, landing };
}

/** Run the S8 landing (the dispatch loop's statements after the labeled
 *  block holding the emitted try) once per non-zero handler value written
 *  anywhere, after the register constants of the dispatch prologue (arm 0's
 *  `pre`). A value maps to a state only when the run is one path ending in
 *  `continue` with a constant index. */
function landingMap(found: Found, arms: ReadonlyMap<number, Arm>): Map<number, number> {
  const out = new Map<number, number>();
  const loop = found.cx.dispatchLoop;
  const h = found.slots.handler;
  const pre = arms.get(0)?.paths.next[0]?.pre;
  if (h === null || loop?.k !== "while" || pre === undefined) return out;
  const at = loop.body.findIndex((x) => x.k === "labeled");
  if (at < 0) return out;
  const values = new Set<number>();
  for (const arm of arms.values()) for (const p of [...arm.paths.next, ...arm.paths.throw]) for (const e of p.events) if (e.slot === h && e.value !== null && e.value !== 0) values.add(e.value);
  const cx: Ctx = { ...found.cx, action: 0 };
  for (const v of values) {
    try {
      const st = new St();
      for (const x of pre) execStmt(x, st, cx);
      st.slots.set(h, num(v));
      st.regs.set("__exc", { t: "exc", of: OTHER });
      const ps = execList(loop.body.slice(at + 1), st, cx);
      const j = ps.length === 1 && ps[0]!.flow.k === "continue" ? ps[0]!.st.slots.get(found.slots.index) : undefined;
      if (j?.t === "num") out.set(v, j.v);
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
    }
  }
  return out;
}

/** The handler value at the end of a path: its last handler write, else the
 *  entry value. A non-constant write refuses (C3/step 3 need constants). */
function handlerAfter(p: ArmPath, slot: string, entry: number | null): number | null {
  for (let i = p.events.length - 1; i >= 0; i--) {
    const e = p.events[i]!;
    if (e.slot === slot) {
      if (e.value === null) refuse("handler-ambiguous", "a non-constant handler write");
      return e.value;
    }
  }
  return entry;
}

function scenario(body: Func, found: Found, k: number, action: number, entryHandler: number | null, keepHandlerWrites = false): ArmPath[] {
  const cx: Ctx = { ...found.cx, action, keepHandlerWrites };
  const st = new St();
  st.slots.set(found.slots.status, num(k === 0 ? 0 : 1));
  st.slots.set(found.slots.index, num(k));
  if (found.slots.handler !== null && entryHandler !== null) st.slots.set(found.slots.handler, num(entryHandler));
  if (cx.actionParam) st.regs.set(cx.actionParam, num(action));
  if (cx.valueParam) st.regs.set(cx.valueParam, { t: "value" });
  const out: ArmPath[] = [];
  for (const p of execList(body.body, st, cx)) {
    const trace = p.st.trace.slice(p.st.armStart);
    const base = { trace, pre: p.st.trace.slice(0, p.st.armStart), conds: p.st.conds, events: p.st.events };
    const f = p.flow;
    if (f.k === "return") {
      if (f.av.t !== "obj") refuse("protocol-shape", `state ${k}: return of a non-iterator-result`);
      const o = f.av as Extract<AV, { t: "obj" }>;
      if (o.done) out.push({ ...base, exit: { k: "complete", value: o.value } });
      else {
        const j = p.st.slots.get(found.slots.index);
        const s = p.st.slots.get(found.slots.status);
        if (j?.t !== "num" || s?.t !== "num" || s.v !== 1) refuse("protocol-shape", `state ${k}: suspension without a constant index / status 1 (C5)`);
        out.push({ ...base, exit: { k: "suspend", to: (j as { v: number }).v, value: o.value, source: sourceOf(o.value, p.st.trace) } });
      }
    } else if (f.k === "throw") out.push({ ...base, exit: { k: "throw", arg: f.arg, sent: isSentAV(f.av), origin: f.origin } });
    else if (f.k === "redispatch") {
      const j = p.st.slots.get(found.slots.index);
      if (j?.t !== "num") refuse("protocol-shape", `state ${k}: re-dispatch to a non-constant index`);
      const h = found.slots.handler === null ? null : p.st.slots.get(found.slots.handler);
      const exc = p.st.regs.get("__exc");
      out.push({ ...base, exit: { k: "redispatch", to: (j as { v: number }).v, handler: h === null ? null : h?.t === "num" ? h.v : "other", ...(keepHandlerWrites ? { sent: exc !== undefined && isSentAV(exc), origin: p.st.excOrigin } : {}) } });
    } else refuse("protocol-shape", `state ${k}: the body falls off its end (${f.k})`);
  }
  return out;
}

function sourceOf(e: Expr, trace: readonly Stmt[]): Expr {
  if (e.k !== "ident" || isSlotName(e.name)) return e;
  for (let i = trace.length - 1; i >= 0; i--) {
    const t = assignTarget(trace[i]!);
    if (t && t.name === e.name) return t.value;
  }
  return e;
}

function execList(list: readonly Stmt[], st: St, cx: Ctx): Path[] {
  let paths: Path[] = [{ st, flow: NORMAL }];
  for (const s of list) {
    const next: Path[] = [];
    for (const p of paths) {
      if (p.flow.k !== "normal") next.push(p);
      else next.push(...execStmt(s, p.st, cx));
    }
    paths = next;
    if (paths.length > MAX_PATHS) refuse("path-limit", `more than ${MAX_PATHS} paths`);
  }
  return paths;
}

function leaf(s: Stmt, st: St, cx: Ctx): void {
  const t = assignTarget(s);
  if (t) {
    const v = evalE(t.value, st, cx);
    if (t.name === "__pc") {
      st.regs.set("__pc", v);
      return;
    }
    if (cx.roles.has(t.name)) {
      st.slots.set(t.name, v);
      st.events.push({ slot: t.name, value: v.t === "num" ? v.v : null, at: st.trace.length });
      if (cx.keepHandlerWrites === true && t.name === cx.handler) st.trace.push(s);
      return;
    }
    if (isSlotName(t.name)) st.slots.set(t.name, v.t === "other" ? { t: "slot", name: t.name } : v);
    else st.regs.set(t.name, t.value.k === "ident" && isSlotName(t.value.name) && !st.slots.has(t.value.name) ? { t: "slot", name: t.value.name } : v);
    if (t.name !== "__exc") st.trace.push(s);
    if (t.value.k === "ident" && t.value.name === cx.index) st.armStart = st.trace.length;
    return;
  }
  if (s.k === "decl" || s.k === "comment" || s.k === "directive") return;
  // Any other leaf may write user state through a call; it never writes a
  // role slot (those are only assigned by name).
  st.trace.push(s);
}

function havoc(list: readonly Stmt[], st: St, cx: Ctx): void {
  someStmt(list, (s) => {
    const t = assignTarget(s);
    if (t) {
      if (cx.roles.has(t.name)) refuse("role-slot-escape", `${t.name} written inside a loop of the body`);
      if (isSlotName(t.name)) st.slots.delete(t.name);
      else st.regs.set(t.name, OTHER);
    }
    return false;
  });
}

function execStmt(s: Stmt, st: St, cx: Ctx): Path[] {
  switch (s.k) {
    case "if": {
      const t = evalTest(s.test, st, cx);
      if (t !== null) return execList(t ? s.then : s.else, st, cx);
      const a = st.clone();
      a.conds.push({ test: s.test, taken: true, at: st.trace.length });
      refine(s.test, a, cx, true);
      const b = st;
      b.conds.push({ test: s.test, taken: false, at: st.trace.length });
      refine(s.test, b, cx, false);
      return [...execList(s.then, a, cx), ...execList(s.else, b, cx)];
    }
    case "labeled":
      return execList(s.body, st, cx).map((p) => (p.flow.k === "break" && p.flow.label === s.label ? { st: p.st, flow: NORMAL } : p));
    case "try": {
      const out: Path[] = [];
      for (const p of execList(s.block, st, cx)) {
        if (p.flow.k === "throw" && s.hasCatch !== false) {
          if (s.param !== null) p.st.regs.set(s.param, { t: "exc", of: p.flow.av });
          p.st.excOrigin = p.flow.origin;
          out.push(...execList(s.handler, p.st, cx));
        } else out.push(p);
      }
      if (!s.finalizer) return out;
      return out.flatMap((p) => execList(s.finalizer!, p.st, cx).map((q) => (q.flow.k === "normal" ? { st: q.st, flow: p.flow } : q)));
    }
    case "while":
      if (s === cx.dispatchLoop) {
        return execList(s.body, st, cx).map((p) =>
          p.flow.k === "normal" || (p.flow.k === "continue" && (p.flow.label === null || p.flow.label === s.label)) ? { st: p.st, flow: { k: "redispatch" } as Flow } : p.flow.k === "break" && (p.flow.label === null || p.flow.label === s.label) ? { st: p.st, flow: NORMAL } : p,
        );
      }
      return userLoop(s, st, cx);
    case "do-while":
    case "for":
    case "for-in":
    case "for-of":
      return userLoop(s, st, cx);
    case "switch": {
      const d = evalE(s.disc, st, cx);
      let starts: number[];
      if (d.t === "num") {
        const m = s.cases.findIndex((c) => c.test !== null && evalE(c.test, st, cx).t === "num" && (evalE(c.test, st, cx) as { v: number }).v === d.v);
        const def = s.cases.findIndex((c) => c.test === null);
        starts = [m >= 0 ? m : def];
      } else {
        starts = s.cases.map((_, j) => j);
        if (!s.cases.some((c) => c.test === null)) starts.push(-1);
      }
      const out: Path[] = [];
      starts.forEach((start, n) => {
        const st2 = n === starts.length - 1 ? st : st.clone();
        if (d.t !== "num") st2.conds.push({ test: s.disc, taken: true, at: st2.trace.length, multi: true });
        const rest = start < 0 ? [] : s.cases.slice(start).flatMap((c) => c.body);
        for (const p of execList(rest, st2, cx)) out.push(p.flow.k === "break" && p.flow.label === null ? { st: p.st, flow: NORMAL } : p);
      });
      return out;
    }
    case "return": {
      const av = s.arg ? evalE(s.arg, st, cx) : OTHER;
      return [{ st, flow: { k: "return", av, arg: s.arg } }];
    }
    case "throw":
      if (s.arg.k === "new" && s.arg.args[0]?.k === "lit" && s.arg.args[0].text.includes("hbc2js: unreachable")) return [];
    {
      // A rethrow (of a caught exception) keeps the first throw's origin.
      const av = evalE(s.arg, st, cx);
      const origin = av.t === "exc" ? st.excOrigin : { arg: s.arg, at: st.trace.length };
      return [{ st, flow: { k: "throw", av, arg: s.arg, origin } }];
    }
    case "break":
      return [{ st, flow: { k: "break", label: s.label } }];
    case "continue":
      return [{ st, flow: { k: "continue", label: s.label } }];
    default:
      leaf(s, st, cx);
      return [{ st, flow: NORMAL }];
  }
}

/** A source loop inside one arm (no yield in it: a yield would be a
 *  suspension, which only returns out of the body): traced whole. A loop
 *  that returns, throws, or leaves to an outer label is not modelled yet. */
function userLoop(s: Stmt, st: St, cx: Ctx): Path[] {
  const body = childLists(s)[0] ?? [];
  const escapes = someStmt(body, (x) => x.k === "return" || x.k === "throw" || ((x.k === "break" || x.k === "continue") && x.label !== null));
  if (escapes) refuse("loop-shape", "a loop inside an arm returns, throws or leaves to an outer label");
  havoc(body, st, cx);
  st.trace.push(s);
  return [{ st, flow: NORMAL }];
}

const isSentAV = (v: AV): boolean => (v.t === "exc" ? isSentAV(v.of) : v.t === "value");
