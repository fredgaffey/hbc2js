// docs/specs/05-emitter.md §4–§7 — per-instruction lowering.
//
// EM-05: every opcode encountered has a lowering; an unknown one is
// E_EMIT_UNSUPPORTED naming it. An instruction is never silently skipped.
import type { Instruction } from "../disasm/decode.ts";
import type { Stmt } from "./ast.ts";
import type { LoweringContext } from "./lower-core.ts";
import { failAt, isTreeTerminator, NO_OP, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";
import { lowerValues } from "./lower-values.ts";
import { lowerProps } from "./lower-props.ts";
import { lowerObjects } from "./lower-objects.ts";
import { lowerEnv, lowerEnvCreate } from "./lower-env.ts";
import { lowerClosures } from "./lower-closures.ts";
import { lowerCalls, lowerNewSite } from "./lower-calls.ts";
import { lowerIteration } from "./lower-iteration.ts";
import { lowerControl } from "./lower-control.ts";

// Public names of the base layer, re-exported so callers outside emit/ (and
// tests) keep importing them from lower.ts.
export type { LoweringTables, LoweringContext } from "./lower-core.ts";
export { prop } from "./lower-core.ts";
export type { RegWriterIndex } from "./lower-regs.ts";
export { buildRegWriterIndex, regWrittenOnlyByIndexed } from "./lower-regs.ts";
export type { NewSite, BlockPlan } from "./lower-plan.ts";
export { planBlock } from "./lower-plan.ts";
// Public names of the opcode families, re-exported the same way.
export { frameArgs } from "./lower-calls.ts";
export { closureFunctionId } from "./lower-closures.ts";
export { argumentsReifiedIn } from "./lower-control.ts";

export function lowerInstruction(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void {
  const name = insn.name;
  if (plan.consumed.has(index)) return;
  if (NO_OP.has(name)) return;
  if (isTreeTerminator(insn)) return;
  if (lowerEnvCreate(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerNewSite(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerValues(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerProps(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerObjects(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerEnv(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerClosures(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerCalls(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerIteration(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerControl(f, insn, index, plan, out) !== UNHANDLED) return;

  return failAt(f, insn, `no lowering for opcode ${name}`);
}
