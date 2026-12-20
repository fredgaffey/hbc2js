// docs/specs/05-emitter.md §4–§7 — lowering of environment creation and environment slot access.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import { isEnvCreate } from "../cfg/env-graph.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, call, envId, id, lit, num, UNDEF } from "./ast.ts";
import { envSlot, envViewHandle } from "./names.ts";
import type { LoweringContext } from "./lower-core.ts";
import { R, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";

const STORE_ENV_VALUE: ReadonlySet<string> = new Set(["StoreToEnvironment", "StoreToEnvironmentL", "StoreNPToEnvironment", "StoreNPToEnvironmentL"]);
const envHandleMovedCache = new WeakMap<readonly Instruction[], ReadonlySet<number>>();
/** Offsets of environment creates whose handle register is read as a *value*
 *  (the stored operand of a Store*ToEnvironment, or the source of a Mov) before
 *  anything else writes that register, scanning forward in instruction order.
 *  The generator spill sits right after its create; a register merely reused
 *  later for ordinary values does not qualify. */
function envHandleMovedAsValue(ins: readonly Instruction[]): ReadonlySet<number> {
  let s = envHandleMovedCache.get(ins);
  if (s !== undefined) return s;
  const moved = new Set<number>();
  for (let i = 0; i < ins.length; i++) {
    const c = ins[i]!;
    if (!isEnvCreate(c.name)) continue;
    const r = c.operands[0]?.value;
    if (r === undefined) continue;
    for (let j = i + 1; j < ins.length; j++) {
      const x = ins[j]!;
      const src = STORE_ENV_VALUE.has(x.name) ? x.operands[2] : x.name === "Mov" || x.name === "MovLong" ? x.operands[1] : undefined;
      if (src !== undefined && src.role === "reg" && src.value === r) { moved.add(c.offset); break; }
      if (writtenRegisters(x).includes(r)) break;
    }
  }
  envHandleMovedCache.set(ins, (s = moved));
  return s;
}

/** S6: a copy's remap target that is read through a runtime view. */
function viewReadExpr(f: LoweringContext, env: number): Expr | undefined {
  const v = f.envViewRead(env);
  if (v === undefined) return undefined;
  if (v.levels === 0) return id(envViewHandle(v.handle));
  f.useHelper("__hbc_env_up");
  return call(id("__hbc_env_up"), [id(envViewHandle(v.handle)), num(v.levels)]);
}
function unresolvedEnvMarker(f: LoweringContext, insn: Instruction, kind: "load" | "store", slot: number): Expr {
  f.useHelper("__hbc_unresolved_env");
  return call(id("__hbc_unresolved_env"), [lit(JSON.stringify(kind)), num(f.fn.index), num(insn.offset), num(slot)]);
}

export function lowerEnvCreate(f: LoweringContext, insn: Instruction, _index: number, _plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  if (isEnvCreate(name)) {
    // §6: a lexical environment has no runtime object. The one thing that *is*
    // emitted is the slot declaration for an environment created inside a loop:
    // there each execution needs its own binding (Hermes allocates a fresh
    // record per iteration), and a `let` in the loop body's own block scope is
    // exactly that. A declaration at the top of the function would make every
    // iteration's closures share one variable — measured on
    // 17-closure-loop-var v99, where the IIFE-captured `var i` prints 2,2,2
    // instead of 0,1,2.
    const slots = f.loopLocalSlotsAt(insn.offset);
    if (slots !== undefined && slots.length > 0) out.push({ k: "decl", kind: "let", names: [...slots] });
    // Sweep 2026-11-29 (`:copy` env spill, fixture 504): a generator body spills
    // a scope's environment handle into its state environment
    // (`CreateTopLevelEnvironment r9, 2; StoreToEnvironment r1, 1, r9`). The
    // handle has no runtime value (every access through it, including after the
    // reload, is resolved statically), but leaving the register unwritten made
    // the spill read an unwritten `r9`. Written `undefined`, as GetEnvironment's
    // handle is, and only where the handle is moved or stored as a value.
    if (envHandleMovedAsValue(f.fn.instructions).has(insn.offset)) out.push(assign(R(V(insn, 0)), UNDEF));
    // S6: an environment created over a closure-environment view keeps the
    // view for the per-site copies that read the environments above it.
    const vp = f.envViewOp(insn);
    if (vp?.k === "view-parent") out.push(assign(id(envViewHandle(vp.node)), RG(insn, 1)));
    return;
  }
  return UNHANDLED;
}

export function lowerEnv(f: LoweringContext, insn: Instruction, _index: number, _plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- environment ----------------------------------------------------------
  // `resolveEnv` returns null only under `--lenient-env` (review M4-H2); the
  // default is still spec 03 §6.4's R3 refusal. The marker throws when reached,
  // so an unknown environment can never be read as `undefined`.
  /** S6: a copy's remap target that is read through a runtime view. */
  switch (name) {
    case "LoadFromEnvironment":
    case "LoadFromEnvironmentL": {
      const view = f.envViewOp(insn);
      if (view !== undefined) {
        f.useHelper("__hbc_env_load");
        return setReg(out, V(insn, 0), call(id("__hbc_env_load"), [RG(insn, 1), num(V(insn, 2))]));
      }
      const env = f.resolveEnv(insn);
      const through = env === null ? undefined : viewReadExpr(f, env);
      if (through !== undefined) {
        f.useHelper("__hbc_env_load");
        return setReg(out, V(insn, 0), call(id("__hbc_env_load"), [through, num(V(insn, 2))]));
      }
      return setReg(out, V(insn, 0), env === null ? unresolvedEnvMarker(f, insn, "load", V(insn, 2)) : envId(envSlot(env, V(insn, 2))));
    }
    case "StoreToEnvironment":
    case "StoreToEnvironmentL":
    case "StoreNPToEnvironment":
    case "StoreNPToEnvironmentL": {
      // `StoreNPToEnvironment` is `StoreToEnvironment`: the NP is a GC
      // write-barrier hint, and emitting anything different is a bug.
      if (f.paramSlotStores.has(insn.offset)) return; // spec 27 section 13: the parameter is the slot
      if (f.envViewOp(insn) !== undefined) {
        f.useHelper("__hbc_env_store");
        out.push({ k: "expr", expr: call(id("__hbc_env_store"), [RG(insn, 0), num(V(insn, 1)), RG(insn, 2)]) });
        return;
      }
      const env = f.resolveEnv(insn);
      const through = env === null ? undefined : viewReadExpr(f, env);
      if (through !== undefined) {
        f.useHelper("__hbc_env_store");
        out.push({ k: "expr", expr: call(id("__hbc_env_store"), [through, num(V(insn, 1)), RG(insn, 2)]) });
        return;
      }
      if (env === null) out.push({ k: "expr", expr: unresolvedEnvMarker(f, insn, "store", V(insn, 1)) });
      else out.push(assign(envId(envSlot(env, V(insn, 1))), RG(insn, 2)));
      return;
    }
    case "GetEnvironment":
    case "GetParentEnvironment":
    case "GetClosureEnvironment": {
      // §6.2 closure environment views: the handle is a runtime object.
      const view = f.envViewOp(insn);
      if (view?.k === "self-env") return setReg(out, V(insn, 0), id(`_c${f.fn.index}`));
      if (view?.k === "closure-env") {
        f.useHelper("__hbc_closure_env");
        return setReg(out, V(insn, 0), call(id("__hbc_closure_env"), [RG(insn, 1)]));
      }
      if (view?.k === "up") {
        f.useHelper("__hbc_env_up");
        return setReg(out, V(insn, 0), call(id("__hbc_env_up"), [RG(insn, 1), num(view.levels)]));
      }
      // An environment handle has no runtime representation: every access
      // through it was resolved statically by spec 03 §6. The register is still
      // written so nothing reads an undeclared name.
      return setReg(out, V(insn, 0), UNDEF);
    }
  }
  return UNHANDLED;
}
