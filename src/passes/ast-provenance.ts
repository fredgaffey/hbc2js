// Moved verbatim from ./ast.ts (split slice A3, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).

// ---------------------------------------------------------------------------
// Bytecode provenance for a stage-B statement (spec
// `docs/specs/passes/20-object-literal.md` §4). Two Hermes opcodes with
// different semantics can lower to the *same* JS AST node — `PutNewOwnById`
// (an own-property define) and `PutById` (a full [[Set]] that walks the
// prototype chain) both print as `o.k = v` — so a rung that may only fire on
// one of them has to ask which instruction the statement came from. That
// answer lives in the emitter's `Origin` stamp plus the function's CFG, both
// of which are framework, not pass, territory (D12a).
import type { FunctionCfg } from "../cfg/types.ts";
import { originOf as emitOriginOf } from "../emit/origin.ts";
/** The emitter's origin stamp, for a rung that rebuilds a statement (single-use-inline). */
export { withOrigin } from "../emit/origin.ts";

/** The bytecode origin recorded on a statement by the emitter, if any.
 *  Absent for a statement no single instruction produced (spec 05 §16). */
export const originOf = emitOriginOf;

const OPCODE_INDEX = new WeakMap<FunctionCfg, ReadonlyMap<number, string>>();

/** Opcode name of the instruction at function-relative byte `offset`, or
 *  `null` when no instruction starts there. Memoised per `FunctionCfg`: the
 *  index is built once and reused by every site of every rung. */
export function opcodeAt(cfg: FunctionCfg, offset: number): string | null {
  let index = OPCODE_INDEX.get(cfg);
  if (index === undefined) {
    const m = new Map<number, string>();
    for (const b of cfg.blocks) for (const insn of b.instructions) m.set(insn.offset, insn.name);
    index = m;
    OPCODE_INDEX.set(cfg, index);
  }
  return index.get(offset) ?? null;
}

/**
 * F24-2 (docs/specs/passes/24-class-recover.md section 2): class-creation
 * *provenance*, read straight off the instruction the emitter stamped on the
 * statement. Shape alone cannot tell a real class from an ES5-transpiled one
 * (spec 24 sections 1.5 and 1.8) -- both are `Object.defineProperty` on a
 * `.prototype` -- so the `class-recover` rung keys on this and nothing else.
 * `null` when no `CreateBaseClass`/`CreateDerivedClass` starts at `offset`.
 */
export interface ClassSite {
  readonly derived: boolean;
  /** Operand 0: the register the constructor value lands in. */
  readonly ctorReg: number;
  /** Operand 1: the register the prototype object lands in. Equal to
   *  `ctorReg` when hermesc aliased them (spec 24 section 1.4 / F24-3). */
  readonly protoReg: number;
  /** Derived form only: the register holding the superclass value. */
  readonly superReg: number | null;
  /** The function-table index of the constructor. */
  readonly ctorFnIdx: number;
  readonly offset: number;
}

const CLASS_SITE_INDEX = new WeakMap<FunctionCfg, ReadonlyMap<number, ClassSite>>();

export function classSiteAt(cfg: FunctionCfg, offset: number): ClassSite | null {
  let index = CLASS_SITE_INDEX.get(cfg);
  if (index === undefined) {
    const m = new Map<number, ClassSite>();
    for (const b of cfg.blocks) {
      for (const insn of b.instructions) {
        const derived = insn.name === "CreateDerivedClass" || insn.name === "CreateDerivedClassLongIndex";
        const base = insn.name === "CreateBaseClass" || insn.name === "CreateBaseClassLongIndex";
        if (!derived && !base) continue;
        // Operand layout (src/emit/lower.ts): base is
        // `dst_ctor, dst_prototype, env, fnIdx`; derived inserts the
        // superclass register before the function index.
        const ops = insn.operands.map((o) => o.value as number);
        m.set(insn.offset, {
          derived,
          ctorReg: ops[0]!,
          protoReg: ops[1]!,
          superReg: derived ? ops[3]! : null,
          ctorFnIdx: derived ? ops[4]! : ops[3]!,
          offset: insn.offset,
        });
      }
    }
    index = m;
    CLASS_SITE_INDEX.set(cfg, index);
  }
  return index.get(offset) ?? null;
}
