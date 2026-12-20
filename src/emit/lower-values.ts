// docs/specs/05-emitter.md §4–§7 — lowering of constants, Mov, arithmetic/comparison/logic, conversions, TypeOfIs.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import type { Stmt } from "./ast.ts";
import { bin, call, id, lit, num, un, UNDEF } from "./ast.ts";
import { bigIntLiteral, stringLiteral } from "./literals.ts";
import { typeOfIsExpr } from "./typeofis.ts";
import type { LoweringContext } from "./lower-core.ts";
import { RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";
import { slotLiveAfter } from "./lower-plan.ts";

const BINARY: Readonly<Record<string, Parameters<typeof bin>[0]>> = {
  Add: "+",
  AddN: "+",
  AddS: "+",
  Sub: "-",
  SubN: "-",
  Mul: "*",
  MulN: "*",
  Div: "/",
  DivN: "/",
  Mod: "%",
  BitAnd: "&",
  BitOr: "|",
  BitXor: "^",
  LShift: "<<",
  RShift: ">>",
  URshift: ">>>",
  Eq: "==",
  Neq: "!=",
  StrictEq: "===",
  StrictNeq: "!==",
  Less: "<",
  LessEq: "<=",
  Greater: ">",
  GreaterEq: ">=",
  InstanceOf: "instanceof",
  IsIn: "in",
};

const UNARY: Readonly<Record<string, Parameters<typeof un>[0]>> = {
  Not: "!",
  Negate: "-",
  BitNot: "~",
  TypeOf: "typeof ",
};

export function lowerValues(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- constants -----------------------------------------------------------
  switch (name) {
    case "LoadConstUndefined":
      return setReg(out, V(insn, 0), UNDEF);
    case "LoadConstNull":
      return setReg(out, V(insn, 0), lit("null"));
    case "LoadConstTrue":
      return setReg(out, V(insn, 0), lit("true"));
    case "LoadConstFalse":
      return setReg(out, V(insn, 0), lit("false"));
    case "LoadConstZero":
      return setReg(out, V(insn, 0), num(0));
    case "LoadConstUInt8":
    case "LoadConstInt":
      return setReg(out, V(insn, 0), num(V(insn, 1)));
    case "LoadConstDouble":
      return setReg(out, V(insn, 0), num(V(insn, 1)));
    case "LoadConstString":
    case "LoadConstStringLongIndex":
      return setReg(out, V(insn, 0), stringLiteral(f.mod, V(insn, 1)));
    case "LoadConstBigInt":
    case "LoadConstBigIntLongIndex":
      return setReg(out, V(insn, 0), bigIntLiteral(f.mod, V(insn, 1), f.fn.index, insn.offset));
    case "LoadConstEmpty":
      // The VM's "empty" sentinel, the value a TDZ binding holds before its
      // initialiser runs. It is only ever compared by `ThrowIfEmpty`; giving it
      // a distinguishable value is what lets that check keep its meaning
      // instead of collapsing into `undefined` (§8: emit no TDZ that the
      // bytecode does not have, but do not erase one it does).
      f.useHelper("__hbc_empty");
      return setReg(out, V(insn, 0), id("__hbc_empty"));
    case "Mov":
    case "MovLong": {
      const at = plan.thisSlotMovs.get(index);
      if (at !== undefined && !slotLiveAfter(f, plan.blockId, at + 1, V(insn, 0))) return;
      return setReg(out, V(insn, 0), RG(insn, 1));
    }
  }

  // --- arithmetic, comparison, logic ---------------------------------------
  const binOp = BINARY[name];
  if (binOp !== undefined) return setReg(out, V(insn, 0), bin(binOp, RG(insn, 1), RG(insn, 2)));
  const unOp = UNARY[name];
  if (unOp !== undefined) return setReg(out, V(insn, 0), un(unOp, RG(insn, 1)));

  switch (name) {
    case "Inc":
    case "Dec": {
      // "JS increment, skips number check": ToNumeric then ±1, so a BigInt
      // operand must stay a BigInt rather than being coerced by unary `+`.
      // The tree keeps that expansion (every pass reads it as an ordinary
      // conditional); the `incdec` mark lets the printer render it as
      // prefix `++`/`--` on the destination, the form hermesc compiles back
      // to this one opcode (incdec-1213, docs/specs/05-emitter.md).
      const s = RG(insn, 1);
      const op = name === "Inc" ? "+" : "-";
      const isBig = bin("===", un("typeof ", s), lit('"bigint"'));
      return setReg(out, V(insn, 0), { k: "cond", test: isBig, then: bin(op, s, lit("1n")), else: bin(op, un("+", s), num(1)), incdec: name === "Inc" ? "++" : "--" });
    }
    case "ToNumber":
      return setReg(out, V(insn, 0), un("+", RG(insn, 1)));
    case "ToNumeric": {
      const s = RG(insn, 1);
      return setReg(out, V(insn, 0), { k: "cond", test: bin("===", un("typeof ", s), lit('"bigint"')), then: s, else: un("+", s) });
    }
    case "ToInt32":
      return setReg(out, V(insn, 0), bin("|", RG(insn, 1), num(0)));
    case "ToUint32":
      return setReg(out, V(insn, 0), bin(">>>", RG(insn, 1), num(0)));
    case "AddEmptyString":
      return setReg(out, V(insn, 0), bin("+", lit('""'), RG(insn, 1)));
    case "ToPropertyKey": {
      const s = RG(insn, 1);
      return setReg(out, V(insn, 0), { k: "cond", test: bin("===", un("typeof ", s), lit('"symbol"')), then: s, else: call(id("String"), [s]) });
    }
    case "TypeOfIs":
      // The mask is a `TypeOfIsTypes` bitset; `Typeof.h` is vendored per pin, so
      // every bit decodes (review M4-H2). A pin without the header still
      // refuses.
      return setReg(out, V(insn, 0), typeOfIsExpr(RG(insn, 1), V(insn, 2), f.typeOfIsTable, { opcode: insn.name, functionIndex: f.fn.index, offset: insn.offset, section: "emit/lower" }));
  }
  return UNHANDLED;
}
