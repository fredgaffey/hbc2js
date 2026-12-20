// src/analysis/babel-async.ts -- module-level proof that an environment slot
// holds Babel's `@babel/runtime/helpers/asyncToGenerator` (through Babel's
// `interopRequireDefault`), docs/specs/passes/34-babel-async-helper.md.
//
// Bytecode-level and allocator-independent: every function of a candidate
// helper module is run through a straight-line symbolic reading (registers
// carry *what* they hold -- `p2`, `G.Promise`, `F3`, a call's rendered text --
// never their number; environment loads are resolved through the env graph to
// the value the owning function stored), and the resulting multiset of
// observable events per closure is compared with the expected event set of
// the real helper. Nothing here is a pass: the framework hands the result to
// stage B as `ModuleView.babelAsyncSlot` (src/passes/tree.ts).
import type { ModuleAnalysis } from "../cfg/types.ts";
import type { Instruction } from "../disasm/decode.ts";
import { scanBundleRegistrations, type ModuleRegistration } from "../deps/dscan.ts";
import { argSlotBase } from "../emit/semantics.ts";
import { objectKeysTolerant } from "../emit/literals.ts";

const GET = /^(TryGetById|GetById)(Short|Long)?$/;
const PUT = /^(PutById|PutByIdLoose|PutByIdStrict|TryPutById|TryPutByIdLoose|TryPutByIdStrict|PutNewOwnById|PutNewOwnByIdShort|PutNewOwnNEById)(Long|Short)?$/;
const CALLN = /^Call([1-4])$/;
const CLOSURE = /^CreateClosure(LongIndex)?$/;
const ENV_LOAD = /^LoadFromEnvironment(L)?$/;
const ENV_STORE = /^Store(NP)?ToEnvironment(L)?$/;
const COND = /^Jmp(True|False|Undefined)(Long)?$/;
/** Operations whose only effect is on registers the reading already models. */
const SILENT = /^(Mov|MovLong|Jmp|JmpLong|CreateEnvironment|CreateFunctionEnvironment|GetEnvironment|GetParentEnvironment|GetClosureEnvironment|AsyncBreakCheck|Debugger|ProfilePoint|DeclareGlobalVar)$/;

/** The symbolic events of one function: what it reads from the world, calls,
 *  writes, tests and returns, each rendered over symbolic values. */
export interface FnEvents {
  readonly paramCount: number;
  readonly handlers: number;
  readonly events: readonly string[];
}

interface TreeReading {
  /** Creation-order DFS of the closure tree rooted at the factory (ordinal 0). */
  readonly order: readonly number[];
  readonly fns: readonly FnEvents[];
  /** `${env}:${slot}` -> symbolic value stored there (or `?multi`). */
  readonly envStores: ReadonlyMap<string, string>;
  /** The symbolic value stored by the instruction at `${fn}:${offset}`. */
  readonly storeAt: ReadonlyMap<string, string>;
}

const MAX = 600;
const cap = (s: string): string => (s.length > MAX ? "?big" : s);

/** Reads the closure tree rooted at `root`, parents before children. */
export function readTree(analysis: ModuleAnalysis, root: number, maxFns = 16, rootOnly = false): TreeReading | null {
  const mod = analysis.module;
  const version = mod.header.version;
  const accessAt = new Map<string, { env: number | null; slot: number }>();
  const order: number[] = [];
  const pending = [root];
  const ordinal = new Map<number, number>();
  // Creation order: BFS by first CreateClosure appearance keeps a parent
  // before every child, which is all the env resolution below needs.
  while (pending.length > 0) {
    const f = pending.shift()!;
    if (ordinal.has(f)) return null; // a function created twice is not a tree
    ordinal.set(f, order.length);
    order.push(f);
    if (order.length > maxFns) return null;
    if (rootOnly) break;
    for (const ins of analysis.decoded(f).instructions) {
      if (!CLOSURE.test(ins.name)) continue;
      const fo = ins.operands.find((o) => o.role === "function");
      if (fo !== undefined && !ordinal.has(fo.value) && !pending.includes(fo.value)) pending.push(fo.value);
    }
  }
  const inTree = new Set(order);
  for (const s of analysis.envGraph.slots) {
    for (const a of s.accesses) if (inTree.has(a.functionIndex)) accessAt.set(`${a.functionIndex}:${a.offset}`, { env: a.env, slot: a.slot });
  }
  const envStores = new Map<string, string>();
  const storeAt = new Map<string, string>();
  const fns: FnEvents[] = [];
  for (const f of order) {
    const fn = analysis.decoded(f);
    const pos = `F${ordinal.get(f)}`;
    const base = argSlotBase(version, fn.header.frameSize);
    const regs = new Map<number, string>();
    const events: string[] = [];
    const objKeys = new Map<number, readonly string[]>();
    const r = (n: number | undefined): string => (n === undefined ? "?" : regs.get(n) ?? "?unset");
    const op = (ins: Instruction, i: number): number | undefined => ins.operands[i]?.value;
    const str = (ins: Instruction): string => {
      const s = ins.operands.find((o) => o.role === "string");
      return s === undefined ? "?" : JSON.stringify(mod.strings.get(s.value));
    };
    const set = (ins: Instruction, v: string): void => {
      const d = op(ins, 0);
      if (d !== undefined) regs.set(d, cap(v));
    };
    for (const ins of fn.instructions) {
      const n = ins.name;
      if (n === "LoadParam" || n === "LoadParamLong") set(ins, `${pos}.p${op(ins, 1)}`);
      else if (n === "LoadThisNS" || n === "CoerceThisNS") set(ins, n === "LoadThisNS" ? `${pos}.this` : r(op(ins, 1)));
      else if (n === "ReifyArguments" || n === "ReifyArgumentsLoose") set(ins, `${pos}.arguments`);
      else if (n === "LoadConstUndefined") set(ins, "undef");
      else if (n === "LoadConstTrue") set(ins, "true");
      else if (n === "LoadConstFalse") set(ins, "false");
      else if (n === "LoadConstNull") set(ins, "null");
      else if (n === "LoadConstZero") set(ins, "#0");
      else if (n === "LoadConstUInt8" || n === "LoadConstInt") set(ins, `#${op(ins, 1)}`);
      else if (n === "LoadConstString" || n === "LoadConstStringLongIndex") set(ins, str(ins));
      else if (n === "GetGlobalObject") set(ins, "G");
      else if (n === "NewObject") set(ins, "{}");
      else if (/^NewObjectWithBuffer(Long)?$/.test(n)) {
        // v>=97: (dst, shape, values); v<=96: (dst, size, count, keys, values).
        // Only the keys matter here; literal values become `put` events.
        const shape = ins.operands.length === 3 ? mod.shapes[op(ins, 1) ?? -1] : undefined;
        const keys = shape !== undefined ? objectKeysTolerant(mod, shape.keyBufferOffset, shape.numProps) : null;
        if (ins.operands.length !== 3) events.push(`op ${n}`);
        objKeys.set(op(ins, 0) ?? -1, keys ?? []);
        set(ins, "{}");
      } else if (/^PutOwnBySlotIdx(Long)?$/.test(n)) {
        const key = objKeys.get(op(ins, 0) ?? -1)?.[op(ins, 2) ?? -1];
        events.push(key === undefined ? `op ${n}` : `put ${r(op(ins, 0))}.${JSON.stringify(key)}=${r(op(ins, 1))}`);
      }
      else if (n === "Mov" || n === "MovLong") set(ins, r(op(ins, 1)));
      else if (GET.test(n)) {
        const name = str(ins);
        // `new C()` reads `C.prototype` for CreateThis; it is not an event.
        if (name !== '"prototype"') events.push(`get ${r(op(ins, 1))}.${name}`);
        set(ins, `${r(op(ins, 1))}.${name}`);
      } else if (n === "GetByIndex") {
        events.push(`getval ${r(op(ins, 1))}[#${op(ins, 2)}]`);
        set(ins, `${r(op(ins, 1))}[#${op(ins, 2)}]`);
      } else if (n === "GetByVal") {
        events.push(`getval ${r(op(ins, 1))}[${r(op(ins, 2))}]`);
        set(ins, `${r(op(ins, 1))}[${r(op(ins, 2))}]`);
      } else if (PUT.test(n)) events.push(`put ${r(op(ins, 0))}.${str(ins)}=${r(op(ins, 1))}`);
      else if (CLOSURE.test(n)) {
        const fo = ins.operands.find((o) => o.role === "function");
        set(ins, fo === undefined ? "?closure" : `F${ordinal.get(fo.value)}`);
      } else if (ENV_STORE.test(n)) {
        const a = accessAt.get(`${f}:${ins.offset}`);
        const v = r(op(ins, 2));
        storeAt.set(`${f}:${ins.offset}`, v);
        if (a === undefined || a.env === null) events.push(`envstore ? = ${v}`);
        else {
          const k = `${a.env}:${a.slot}`;
          envStores.set(k, envStores.has(k) ? "?multi" : v);
        }
      } else if (ENV_LOAD.test(n)) {
        const a = accessAt.get(`${f}:${ins.offset}`);
        set(ins, a === undefined || a.env === null ? "?env" : envStores.get(`${a.env}:${a.slot}`) ?? "?env-unstored");
      } else if (CALLN.test(n) || n === "Call" || n === "CallLong" || n === "Construct" || n === "ConstructLong") {
        const m = CALLN.exec(n);
        const callee = r(op(ins, 1));
        let args: string[];
        if (m !== null) args = ins.operands.slice(2).map((o) => r(o.value));
        else {
          const argc = op(ins, 2) ?? 0;
          args = [];
          for (let i = 0; i < argc; i++) args.push(r(base - i));
        }
        const isNew = n.startsWith("Construct");
        const text = `${isNew ? "new " : ""}${callee}(${args.slice(isNew ? 1 : 0).join(";")})`;
        events.push(isNew ? text : `call ${text}`);
        set(ins, text);
      } else if (n === "CreateThis" || n === "CreateThisForNew") set(ins, "?this-of-new");
      else if (n === "SelectObject") {
        // SelectObject(dst, this, ret): the result of the preceding Construct.
        set(ins, r(op(ins, 2)));
      } else if (COND.test(n)) events.push(`cond ${r(ins.operands.find((o) => o.role === "reg")?.value)}`);
      else if (n === "Catch") {
        events.push("catch");
        set(ins, `${pos}.exc`);
      } else if (n === "Ret") events.push(`ret ${r(op(ins, 0))}`);
      else if (n === "Throw") events.push(`throw ${r(op(ins, 0))}`);
      else if (SILENT.test(n)) {
        if (n === "CreateEnvironment" || n === "CreateFunctionEnvironment" || n === "GetEnvironment" || n === "GetParentEnvironment" || n === "GetClosureEnvironment") set(ins, "env");
      } else {
        events.push(`op ${n}`);
        if (ins.operands[0]?.role === "reg") set(ins, `?${n}`);
      }
    }
    fns.push({ paramCount: fn.header.paramCount, handlers: fn.handlers.length, events: [...events].sort() });
  }
  return { order, fns, envStores, storeAt };
}

/** One line per closure, the fingerprint's comparable form. */
export function renderTree(t: TreeReading): string[] {
  return t.fns.map((f, i) => `F${i} params=${f.paramCount} handlers=${f.handlers} :: ${f.events.join(" | ")}`);
}

/** Babel's runtime-helper exports tail, the factory closure F0 of both helpers:
 *  `module.exports = f, module.exports.__esModule = true,
 *  module.exports["default"] = module.exports;` (`F0.p5` is Metro's `module`). */
const tail = (f: string): string =>
  `get F0.p5."exports" | get F0.p5."exports" | get F0.p5."exports" | put F0.p5."exports"."__esModule"=true | put F0.p5."exports"."default"=F0.p5."exports" | put F0.p5."exports"=${f} | ret undef`;

const STEP = 'F1.p1[F1.p6](F1.p1;F1.p7)';
const RES = `G."Promise"."resolve"(G."Promise";${STEP}."value")`;
const GEN = 'F2.p1."apply"(F2.p1;F3.this;F3.arguments)';

/**
 * Expected event lines (see `renderTree`) of `@babel/runtime/helpers/
 * asyncToGenerator.js` 7.x, closure by closure in creation order: F0 the
 * factory, F1 `asyncGeneratorStep`, F2 `_asyncToGenerator`, F3 the wrapper it
 * returns, F4 the Promise executor, F5 `_next`, F6 `_throw`. Each entry lists
 * the accepted alternatives: at v>=98 hermesc inlines `_next(void 0)` into F4.
 * Measured on rn-template (v94, Metro `-O`) and construct 580 at all five
 * versions (spec 34 section 1).
 */
export const ASYNC_TO_GENERATOR: readonly (readonly string[])[] = [
  [tail("F2")],
  [`call ${STEP} | call F1.p2(undef;${STEP}."value") | call F1.p3(undef;F1.exc) | call ${RES} | call ${RES}."then"(${RES};F1.p4;F1.p5) | catch | cond ${STEP}."done" | get ${STEP}."done" | get ${STEP}."value" | get G."Promise" | get G."Promise"."resolve" | get ${RES}."then" | getval F1.p1[F1.p6] | ret undef | ret undef`],
  ["ret F3"],
  ['get G."Promise" | new G."Promise"(F4) | ret new G."Promise"(F4)'],
  [
    `call ${GEN} | call F5(undef;undef) | get F2.p1."apply" | ret undef`,
    `call F1(undef;${GEN};F4.p1;F4.p2;F5;F6;"next";undef) | call ${GEN} | get F2.p1."apply" | ret undef`,
  ],
  [`call F1(undef;${GEN};F4.p1;F4.p2;F5;F6;"next";F5.p1) | ret undef`],
  [`call F1(undef;${GEN};F4.p1;F4.p2;F5;F6;"throw";F6.p1) | ret undef`],
];
export const ASYNC_TO_GENERATOR_PARAMS = [8, 8, 2, 1, 3, 2, 2] as const;

/** `@babel/runtime/helpers/interopRequireDefault.js`: F0 the factory, F1
 *  `e && e.__esModule ? e : { default: e }`. */
export const INTEROP_REQUIRE_DEFAULT: readonly (readonly string[])[] = [
  [tail("F1")],
  ['cond F1.p1 | cond F1.p1."__esModule" | get F1.p1."__esModule" | put {}."default"=F1.p1 | ret {}'],
];
export const INTEROP_REQUIRE_DEFAULT_PARAMS = [8, 2] as const;

/** `true` when the closure tree reads, line for line, as one of each
 *  closure's accepted alternatives. */
export function treeMatches(t: TreeReading, expected: readonly (readonly string[])[], params: readonly number[]): boolean {
  if (t.fns.length !== expected.length) return false;
  const lines = renderTree(t);
  return expected.every((alts, i) => {
    const got = lines[i]!.replace(/^F\d+ params=\d+ handlers=\d+ :: /, "");
    return t.fns[i]!.paramCount === params[i] && t.fns[i]!.handlers === (i === 1 && expected === ASYNC_TO_GENERATOR ? 1 : 0) && alts.includes(got);
  });
}

/** What a Metro module's helper-module dependency was proved to be. */
export type HelperKind = "asyncToGenerator" | "interopRequireDefault";

/**
 * The environment slots of `analysis` that provably hold, for the module
 * that owns them, `interopRequireDefault(require(asyncToGenerator))` -- so
 * that `slot.default` is Babel's `_asyncToGenerator`. Keyed `${env}:${slot}`.
 *
 * Proof obligations (spec 34 section 2): the slot's env is created by a
 * Metro factory (`__d(factory, id, deps)`); the slot has exactly one store
 * anywhere in the bundle, in that factory; the stored value reads as
 * `F0.p2(undef;F0.p7[#j])(undef;F0.p2(undef;F0.p7[#k]))` -- `_$$_REQUIRE`
 * (param 2) of `_dependencyMap` (param 7) entries -- with dep j an
 * interopRequireDefault module and dep k an asyncToGenerator module by
 * fingerprint; and `_$$_REQUIRE`, `_dependencyMap` are never written.
 */
export function babelAsyncSlots(analysis: ModuleAnalysis): ReadonlySet<string> {
  const out = new Set<string>();
  const mod = analysis.module;
  let regs: ModuleRegistration[];
  try {
    regs = scanBundleRegistrations(mod, (_m, i) => analysis.decoded(i));
  } catch {
    return out;
  }
  if (regs.length === 0) return out;
  const kindCache = new Map<number, HelperKind | null>();
  const byId = new Map<number, ModuleRegistration>();
  for (const r of regs) if (r.moduleId !== null && !byId.has(r.moduleId)) byId.set(r.moduleId, r);
  const kindOf = (moduleId: number): HelperKind | null => {
    if (kindCache.has(moduleId)) return kindCache.get(moduleId)!;
    const reg = byId.get(moduleId);
    let k: HelperKind | null = null;
    // Cheap pre-filter before a reading: a helper factory is tiny.
    if (reg !== undefined && analysis.decoded(reg.factoryFunctionIndex).instructions.length < 40) {
      // Scoped analysis (fn-fast-1214): the helper module is outside the
      // family; read it through its own (tiny) family's analysis.
      const own = analysis.scope !== undefined && !analysis.scope.has(reg.factoryFunctionIndex) && analysis.rescope !== undefined ? analysis.rescope(reg.factoryFunctionIndex) : analysis;
      const t = readTree(own, reg.factoryFunctionIndex, 8);
      if (t !== null && treeMatches(t, ASYNC_TO_GENERATOR, ASYNC_TO_GENERATOR_PARAMS)) k = "asyncToGenerator";
      else if (t !== null && treeMatches(t, INTEROP_REQUIRE_DEFAULT, INTEROP_REQUIRE_DEFAULT_PARAMS)) k = "interopRequireDefault";
    }
    kindCache.set(moduleId, k);
    return k;
  };
  const SHAPE = /^F0\.p2\(undef;F0\.p7\[#(\d+)\]\)\(undef;F0\.p2\(undef;F0\.p7\[#(\d+)\]\)\)$/;
  const slotsByEnv = new Map<number, (typeof analysis.envGraph.slots)[number][]>();
  for (const s of analysis.envGraph.slots) {
    const l = slotsByEnv.get(s.env);
    if (l === undefined) slotsByEnv.set(s.env, [s]);
    else l.push(s);
  }
  const envsByOwner = new Map<number, number[]>();
  for (const n of analysis.envGraph.nodes) {
    const l = envsByOwner.get(n.ownerFunction);
    if (l === undefined) envsByOwner.set(n.ownerFunction, [n.id]);
    else l.push(n.id);
  }
  // Helpers first: a bundle without Babel's asyncToGenerator pays one cheap
  // reading per tiny dependency-free factory and nothing more.
  const asyncIds = new Set<number>();
  // Scoped analysis: only helpers a family factory depends on can matter.
  let wanted: Set<number> | undefined;
  if (analysis.scope !== undefined) {
    wanted = new Set();
    for (const r of regs) if (analysis.scope.has(r.factoryFunctionIndex)) for (const d of r.depIds ?? []) wanted.add(d);
  }
  for (const r of regs) if (r.moduleId !== null && (wanted === undefined || wanted.has(r.moduleId)) && (r.depIds === null || r.depIds.length === 0) && kindOf(r.moduleId) === "asyncToGenerator") asyncIds.add(r.moduleId);
  if (asyncIds.size === 0) return out;
  for (const reg of regs) {
    if (reg.depIds === null || !reg.depIds.some((d) => asyncIds.has(d))) continue;
    const f = reg.factoryFunctionIndex;
    if (analysis.scope !== undefined && !analysis.scope.has(f)) continue; // scoped analysis: the family only
    const fn = analysis.decoded(f);
    // Candidate stores only: a factory that never stores to its own env, or
    // never reads `_dependencyMap` twice, has nothing to prove.
    const envs = envsByOwner.get(f) ?? [];
    if (envs.length === 0) continue;
    // The reading is straight-line, so the proof only trusts a store that no
    // branch precedes: every register it reads then has exactly one reaching
    // definition, the textually last one (spec 34 section 2, P-2).
    const firstBranch = fn.instructions.find((ins) => ins.kind !== "normal")?.offset ?? Number.POSITIVE_INFINITY;
    let reading: TreeReading | null | undefined;
    for (const env of envs) {
      for (const s of slotsByEnv.get(env) ?? []) {
        const stores = s.accesses.filter((a) => a.kind === "store");
        if (stores.length !== 1 || stores[0]!.functionIndex !== f || stores[0]!.offset > firstBranch) continue;
        if (reading === undefined) reading = readFactory(analysis, f);
        const v = reading?.storeAt.get(`${f}:${stores[0]!.offset}`);
        const m = v === undefined ? null : SHAPE.exec(v);
        if (m === null) continue;
        const j = reg.depIds[Number(m[1])];
        const k = reg.depIds[Number(m[2])];
        if (j === undefined || k === undefined) continue;
        if (kindOf(j) === "interopRequireDefault" && kindOf(k) === "asyncToGenerator") out.add(`${env}:${s.slot}`);
      }
    }
  }
  return out;
}

/** The factory alone (not its closures): its stores are all the proof needs. */
function readFactory(analysis: ModuleAnalysis, f: number): TreeReading | null {
  return readTree(analysis, f, Number.POSITIVE_INFINITY, true);
}

export type { ModuleRegistration };
export { scanBundleRegistrations };
