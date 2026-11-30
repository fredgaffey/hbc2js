// src/deps/wscan.ts — Re.Pack/webpack module-object recovery, and the
// bundle-kind decision (docs/specs/32-webpack-inventory.md).
//
// A webpack bundle has no `__d`. A chunk pushes `[[chunkIds], {id: factory}]`
// onto `self.webpackChunk_<name>`; the main runtime keeps the same
// integer-keyed object of factories in its IIFE. Hermes builds that object
// with `NewObject*` followed by one by-index store per entry
// (`PutOwnByIndex[L]` / `DefineOwnByIndex[L]`, or a by-value store with a
// numeric constant key past uint32). An object counts only when every
// by-index store into it is a fresh closure; the whole scanner runs only
// when Metro's `__d` scan found nothing and the string table names a
// `webpackChunk` global. Derived from observed hermesc output, not from
// any other decompiler.

import type { HbcModule } from "../parse/types.ts";
import type { DecodedFunction } from "../disasm/decode.ts";
import { scanBundleRegistrations } from "./dscan.ts";
import type { ModuleRegistration } from "./dscan.ts";

export type BundleKind = "metro" | "webpack" | "none";

const CREATE_CLOSURE = new Set(["CreateClosure", "CreateClosureLongIndex"]);
const BY_INDEX = new Set(["PutOwnByIndex", "PutOwnByIndexL", "DefineOwnByIndex", "DefineOwnByIndexL"]);
const BY_VAL = new Set(["PutOwnByVal", "DefineOwnByVal"]);
const NUMERIC_CONST = new Set(["LoadConstZero", "LoadConstUInt8", "LoadConstInt", "LoadConstDouble"]);
const CALL_WITH_ARG = new Set(["Call2", "Call3", "Call4"]);

type Reg = { kind: "closure"; fn: number } | { kind: "object"; alloc: number } | { kind: "num"; value: number } | { kind: "require" } | undefined;

interface ModuleObject {
  bad: boolean;
  entries: { id: number; fn: number }[];
}

/** Stores, jumps and returns read their first register operand. */
function writesFirstOperand(name: string): boolean {
  return !/^(Put|Define|Store|Jmp|J[A-Z]|Ret|Throw|Switch)/.test(name);
}

function constValue(insn: DecodedFunction["instructions"][number]): number | null {
  if (insn.name === "LoadConstZero") return 0;
  const v = insn.operands[1]?.value;
  return typeof v === "number" ? v : null;
}

function directChildren(mod: HbcModule, fn: DecodedFunction, seen: Set<number>): number[] {
  const out: number[] = [];
  for (const insn of fn.instructions) {
    for (const op of insn.operands) {
      if (op.role === "function" && !seen.has(op.value) && op.value < mod.functions.length) {
        seen.add(op.value);
        out.push(op.value);
      }
    }
  }
  return out;
}

/** Module objects built in one function: every all-closure, integer-keyed
 *  object literal, in store order. */
function scanModuleObjects(fn: DecodedFunction): { id: number; fn: number }[] {
  const regs = new Map<number, Reg>();
  const objects: ModuleObject[] = [];
  for (const insn of fn.instructions) {
    const ops = insn.operands;
    const dst = ops[0]?.role === "reg" ? ops[0].value : undefined;
    if (insn.name.startsWith("NewObject") && dst !== undefined) {
      objects.push({ bad: false, entries: [] });
      regs.set(dst, { kind: "object", alloc: objects.length - 1 });
      continue;
    }
    if (CREATE_CLOSURE.has(insn.name) && dst !== undefined) {
      const fnOp = ops.find((o) => o.role === "function");
      regs.set(dst, fnOp !== undefined ? { kind: "closure", fn: fnOp.value } : undefined);
      continue;
    }
    if (NUMERIC_CONST.has(insn.name) && dst !== undefined) {
      const value = constValue(insn);
      regs.set(dst, value !== null ? { kind: "num", value } : undefined);
      continue;
    }
    if (BY_INDEX.has(insn.name) || BY_VAL.has(insn.name)) {
      // Stores write no register: [object, value, key].
      const obj = regs.get(ops[0]!.value);
      if (obj?.kind !== "object") continue;
      const target = objects[obj.alloc]!;
      const val = regs.get(ops[1]!.value);
      let id: number | null = null;
      if (BY_INDEX.has(insn.name)) id = ops[2]?.value ?? null;
      else {
        const key = ops[2]?.role === "reg" ? regs.get(ops[2].value) : undefined;
        id = key?.kind === "num" && Number.isInteger(key.value) && key.value >= 0 ? key.value : null;
      }
      if (val?.kind === "closure" && id !== null) target.entries.push({ id, fn: val.fn });
      else target.bad = true;
      continue;
    }
    if (insn.name === "Mov" && dst !== undefined && ops[1]?.role === "reg") {
      regs.set(dst, regs.get(ops[1].value));
      continue;
    }
    if (dst !== undefined && writesFirstOperand(insn.name)) {
      regs.set(dst, undefined);
    }
  }
  return objects.filter((o) => !o.bad && o.entries.length > 0).flatMap((o) => o.entries);
}

/** Numeric first arguments of calls through the factory's third parameter
 *  (`__webpack_require__`), in call order, de-duplicated. */
export function webpackFactoryDeps(fn: DecodedFunction): number[] {
  const regs = new Map<number, Reg>();
  const deps: number[] = [];
  for (const insn of fn.instructions) {
    const ops = insn.operands;
    const dst = ops[0]?.role === "reg" ? ops[0].value : undefined;
    if (insn.name === "LoadParam" && dst !== undefined) {
      regs.set(dst, ops[1]?.value === 3 ? { kind: "require" } : undefined);
      continue;
    }
    if (NUMERIC_CONST.has(insn.name) && dst !== undefined) {
      const value = constValue(insn);
      regs.set(dst, value !== null ? { kind: "num", value } : undefined);
      continue;
    }
    if (insn.name === "Mov" && dst !== undefined && ops[1]?.role === "reg") {
      regs.set(dst, regs.get(ops[1].value));
      continue;
    }
    if (CALL_WITH_ARG.has(insn.name) && ops.length >= 4) {
      const callee = regs.get(ops[1]!.value);
      const arg = regs.get(ops[3]!.value);
      if (callee?.kind === "require" && arg?.kind === "num" && !deps.includes(arg.value)) deps.push(arg.value);
    }
    if (dst !== undefined && writesFirstOperand(insn.name)) {
      regs.set(dst, undefined);
    }
  }
  return deps;
}

/** The string table names a webpack runtime: a `webpackChunk` global
 *  (spec 32), or (spec 36) the runtime's own `__webpack_require__` function
 *  name or Re.Pack's `__repack__` global, which a single-bundle rspack build
 *  without chunk loading still keeps. */
function hasWebpackChunkGlobal(mod: HbcModule): boolean {
  for (let i = 0; i < mod.strings.count; i++) {
    const s = mod.strings.get(i);
    if (s.startsWith("webpackChunk") || s === "__webpack_require__" || s === "__repack__") return true;
  }
  return false;
}

/** Spec 36 §3: the module ids a webpack runtime starts with. Numeric
 *  constants passed as the first argument of plain (`this` undefined) calls
 *  in the global function, the functions it creates directly, and the
 *  non-factory closures those create, in instruction order (a nested
 *  closure is visited where it is created), limited to `known` ids. */
export function webpackStartupIds(mod: HbcModule, decode: (mod: HbcModule, index: number) => DecodedFunction, known: ReadonlySet<number>, factories: ReadonlySet<number>): number[] {
  const out: number[] = [];
  const visited = new Set<number>();
  const walk = (idx: number, depth: number): void => {
    if (visited.has(idx) || factories.has(idx) || idx >= mod.functions.length) return;
    visited.add(idx);
    const fn = decode(mod, idx);
    const regs = new Map<number, number | "undef" | undefined>();
    for (const insn of fn.instructions) {
      const ops = insn.operands;
      const dst = ops[0]?.role === "reg" ? ops[0].value : undefined;
      if (CREATE_CLOSURE.has(insn.name) && depth < 2) {
        const target = ops.find((o) => o.role === "function");
        if (target !== undefined) walk(target.value, depth + 1);
      }
      if (CALL_WITH_ARG.has(insn.name) && ops.length >= 4) {
        const thisArg = regs.get(ops[2]!.value);
        const arg = regs.get(ops[3]!.value);
        if (thisArg === "undef" && typeof arg === "number" && known.has(arg) && !out.includes(arg)) out.push(arg);
      }
      if (dst === undefined) continue;
      if (NUMERIC_CONST.has(insn.name)) regs.set(dst, constValue(insn) ?? undefined);
      else if (insn.name === "LoadConstUndefined") regs.set(dst, "undef");
      else if (insn.name === "Mov" && ops[1]?.role === "reg") regs.set(dst, regs.get(ops[1].value));
      else if (writesFirstOperand(insn.name)) regs.set(dst, undefined);
    }
  };
  walk(0, 0);
  return out;
}

/** #37607: rspack inlines the entry module's body into the runtime as a
 *  closure the runtime IIFE creates and calls; it reaches
 *  `__webpack_require__` through the IIFE's environment, not a parameter.
 *  Found as the last non-factory closure created by a function the global
 *  function creates, whose plain call with a `known` numeric id goes through
 *  a callee loaded from its parent's environment. `requireSlot` is that
 *  environment slot; `objectSlots` are the parent's slots stored a fresh
 *  object (`__webpack_exports__`). `ids` are the startup ids it requires. */
export interface WebpackEntryClosure {
  readonly fn: number;
  readonly parentFn: number;
  readonly requireSlot: number;
  readonly objectSlots: readonly number[];
  readonly ids: readonly number[];
}

export function webpackEntryClosure(mod: HbcModule, decode: (mod: HbcModule, index: number) => DecodedFunction, known: ReadonlySet<number>, factories: ReadonlySet<number>): WebpackEntryClosure | null {
  if (mod.functions.length === 0) return null;
  let found: WebpackEntryClosure | null = null;
  const closureTargets = (fn: DecodedFunction): number[] =>
    fn.instructions.filter((i) => CREATE_CLOSURE.has(i.name)).flatMap((i) => i.operands.filter((o) => o.role === "function").map((o) => o.value));
  for (const parentFn of closureTargets(decode(mod, 0))) {
    if (factories.has(parentFn) || parentFn >= mod.functions.length || parentFn === 0) continue;
    const parent = decode(mod, parentFn);
    const objectSlots = new Set<number>();
    const objRegs = new Set<number>();
    for (const insn of parent.instructions) {
      const ops = insn.operands;
      if (insn.name === "NewObject" || insn.name === "NewObjectWithBuffer") objRegs.add(ops[0]!.value);
      else if ((insn.name === "StoreToEnvironment" || insn.name === "StoreNPToEnvironment") && objRegs.has(ops[2]!.value)) objectSlots.add(ops[1]!.value);
      else if (ops[0]?.role === "reg" && writesFirstOperand(insn.name)) objRegs.delete(ops[0].value);
    }
    for (const child of closureTargets(parent)) {
      if (factories.has(child) || child >= mod.functions.length || child === parentFn) continue;
      const fn = decode(mod, child);
      const parentEnv = new Set<number>();
      const regs = new Map<number, { slot: number } | number | "undef" | undefined>();
      const ids: number[] = [];
      let requireSlot: number | null = null;
      for (const insn of fn.instructions) {
        const ops = insn.operands;
        if (CALL_WITH_ARG.has(insn.name) && ops.length >= 4) {
          const callee = regs.get(ops[1]!.value);
          const arg = regs.get(ops[3]!.value);
          if (regs.get(ops[2]!.value) === "undef" && typeof arg === "number" && known.has(arg) && typeof callee === "object" && callee !== null && (requireSlot === null || requireSlot === callee.slot)) {
            requireSlot = callee.slot;
            if (!ids.includes(arg)) ids.push(arg);
          }
        }
        const dst = ops[0]?.role === "reg" ? ops[0].value : undefined;
        if (dst === undefined) continue;
        if (insn.name === "GetEnvironment" && ops.length === 2 && ops[1]!.value === 0) { parentEnv.add(dst); regs.set(dst, undefined); }
        else if ((insn.name === "LoadFromEnvironment" || insn.name === "LoadFromEnvironmentL") && parentEnv.has(ops[1]!.value)) regs.set(dst, { slot: ops[2]!.value });
        else if (NUMERIC_CONST.has(insn.name)) regs.set(dst, constValue(insn) ?? undefined);
        else if (insn.name === "LoadConstUndefined") regs.set(dst, "undef");
        else if (insn.name === "Mov" && ops[1]?.role === "reg") regs.set(dst, regs.get(ops[1].value));
        else if (writesFirstOperand(insn.name)) { regs.set(dst, undefined); parentEnv.delete(dst); }
      }
      if (requireSlot !== null) found = { fn: child, parentFn, requireSlot, objectSlots: [...objectSlots].sort((a, b) => a - b), ids };
    }
  }
  return found;
}

/** Webpack module registrations: module objects in `global` and in the
 *  functions it creates directly (the main runtime's IIFE). */
export function scanWebpackRegistrations(mod: HbcModule, decode: (mod: HbcModule, index: number) => DecodedFunction): ModuleRegistration[] {
  if (mod.functions.length === 0) return [];
  const globalFn = decode(mod, 0);
  const fns = [0, ...directChildren(mod, globalFn, new Set([0]))];
  const out: ModuleRegistration[] = [];
  const taken = new Set<number>();
  for (const idx of fns) {
    for (const e of scanModuleObjects(idx === 0 ? globalFn : decode(mod, idx))) {
      if (taken.has(e.fn) || e.fn >= mod.functions.length) continue;
      taken.add(e.fn);
      const depIds = webpackFactoryDeps(decode(mod, e.fn));
      out.push({ factoryFunctionIndex: e.fn, moduleId: e.id, depCount: depIds.length, depIds });
    }
  }
  return out;
}

/** The bundle's module system and its registrations: Metro `__d` first (a
 *  Metro inventory never changes), then webpack only when a `webpackChunk`
 *  global is named. */
export function scanBundle(mod: HbcModule, decode: (mod: HbcModule, index: number) => DecodedFunction): { kind: BundleKind; registrations: ModuleRegistration[] } {
  const metro = scanBundleRegistrations(mod, decode);
  if (metro.length > 0) return { kind: "metro", registrations: metro };
  if (hasWebpackChunkGlobal(mod)) {
    const wp = scanWebpackRegistrations(mod, decode);
    if (wp.length > 0) return { kind: "webpack", registrations: wp };
  }
  return { kind: "none", registrations: [] };
}
