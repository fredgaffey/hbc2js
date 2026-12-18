// docs/specs/05-emitter.md §4–§7 — lowering of arguments, parameters, this/globals, throws, Catch and the v<=96 generator protocol.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import type { Stmt } from "./ast.ts";
import { assign, bin, call, id, lit, member, num, un, UNDEF } from "./ast.ts";
import { EXC_VALUE, GEN_DONE, GEN_IS_RETURN, GEN_SENT, GEN_STATE, quote } from "./names.ts";
import type { LoweringContext } from "./lower-core.ts";
import { argsSource, coerceThis, defineProperty, hasOwn, prop, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";

export function lowerControl(f: LoweringContext, insn: Instruction, _index: number, _plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- arguments ------------------------------------------------------------
  switch (name) {
    case "ReifyArguments":
    case "ReifyArgumentsLoose":
    case "ReifyArgumentsStrict":
      f.useHelper("__hbc_arguments");
      return setReg(out, V(insn, 0), call(id("__hbc_arguments"), [f.argsExpr]));
    case "GetArgumentsLength":
      return setReg(out, V(insn, 0), prop(argsSource(f, insn, 1), "length"));
    case "GetArgumentsPropByVal":
    case "GetArgumentsPropByValLoose":
    case "GetArgumentsPropByValStrict":
      return setReg(out, V(insn, 0), member(argsSource(f, insn, 2), RG(insn, 1), true));
  }

  // --- this, globals, misc --------------------------------------------------
  switch (name) {
    case "LoadParam":
    case "LoadParamLong":
      return setReg(out, V(insn, 0), f.paramExpr(V(insn, 1)));
    case "LoadThisNS":
      // `hermesc` compiles a bare `this` in a NON-strict function to exactly
      // this opcode, because the sloppy-mode call protocol has already done the
      // coercion the opcode describes: ES2024 10.2.1.2 OrdinaryCallBindThis maps
      // null/undefined to the global object and boxes a primitive receiver
      // before the body runs. So inside a sloppy function `this` and the
      // explicit ternary denote the same value, and `this` is the form that
      // round-trips back through hermesc (docs/BUGS.md, 2026-09-01 "LoadThisNS
      // lowering"). Two cases keep the explicit coercion: a strict function,
      // where the call protocol leaves `this` uncoerced, and an opcode-era
      // generator body, whose `thisExpr` is the captured `__this` variable
      // rather than the body's own receiver.
      if (!f.fn.header.flags.strictMode && f.thisExpr.k === "this") return setReg(out, V(insn, 0), f.thisExpr);
      return setReg(out, V(insn, 0), coerceThis(f.thisExpr));
    case "CoerceThisNS":
      return setReg(out, V(insn, 0), coerceThis(RG(insn, 1)));
    case "GetGlobalObject":
      return setReg(out, V(insn, 0), id("globalThis"));
    case "GetNewTarget":
      return setReg(out, V(insn, 0), f.newTargetExpr);
    case "DeclareGlobalVar": {
      const text = f.mod.strings.get(V(insn, 0));
      // `var` semantics: create the binding if it is not already there, rather
      // than clobbering a value a previous declaration already stored.
      // `__proto__` is the one name whose plain store does not create an own
      // property: it runs the inherited Object.prototype setter (replacing the
      // global object's prototype), so declare it with defineProperty
      // (constructs/1230).
      const declare: Stmt =
        text === "__proto__"
          ? defineProperty(id("globalThis"), lit(quote(text)), [{ key: "value", value: UNDEF }, { key: "writable", value: lit("true") }], true)
          : assign(prop(id("globalThis"), text), UNDEF);
      out.push({
        k: "if",
        test: un("!", hasOwn(id("globalThis"), lit(quote(text)))),
        then: [declare],
        else: [],
      });
      return;
    }
    case "ThrowIfHasRestrictedGlobalProperty": {
      const text = f.mod.strings.get(V(insn, 0));
      out.push({
        k: "if",
        test: bin("in", lit(quote(text)), id("globalThis")),
        then: [{ k: "throw", arg: { k: "new", callee: id("SyntaxError"), args: [lit(quote(`Cannot declare global property '${text}'`))] } }],
        else: [],
      });
      return;
    }
    case "Catch":
      // The exception value travels through the emitter's per-function `__exc`,
      // so a handler shared by several regions still sees the right value.
      return setReg(out, V(insn, 0), id(EXC_VALUE));
    case "ThrowIfEmpty": {
      f.useHelper("__hbc_empty");
      out.push({
        k: "if",
        test: bin("===", RG(insn, 1), id("__hbc_empty")),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit('"accessing an uninitialized variable"')] } }],
        else: [],
      });
      return setReg(out, V(insn, 0), RG(insn, 1));
    }
    case "ThrowIfUndefined": {
      out.push({
        k: "if",
        test: bin("===", RG(insn, 1), UNDEF),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit('"accessing an uninitialized variable"')] } }],
        else: [],
      });
      return setReg(out, V(insn, 0), RG(insn, 1));
    }
    case "ThrowIfThisInitialized": {
      f.useHelper("__hbc_empty");
      out.push({
        k: "if",
        test: bin("!==", RG(insn, 0), id("__hbc_empty")),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit('"super() called twice"')] } }],
        else: [],
      });
      return;
    }
  }

  // --- v<=96 generator protocol (§7.2.1) ------------------------------------
  switch (name) {
    case "SaveGenerator":
    case "SaveGeneratorLong": {
      const state = f.suspendStateFor(insn.offset);
      out.push(assign(id(GEN_STATE), num(state)));
      return;
    }
    case "ResumeGenerator": {
      setReg(out, V(insn, 0), id(GEN_SENT));
      setReg(out, V(insn, 1), id(GEN_IS_RETURN));
      // The VM implements `.throw()` by raising at the saved pc; reproducing
      // that here is what makes the exception unwind through the body's own
      // handlers (§7.2.1).
      out.push({ k: "if", test: id("__isThrow"), then: [{ k: "throw", arg: id(GEN_SENT) }], else: [] });
      return;
    }
    case "CompleteGenerator":
      out.push(assign(id(GEN_DONE), lit("true")));
      return;
  }
  return UNHANDLED;
}

/** The `argumentsReified` rule (`LoweringContext.argumentsReified`): the
 *  function materialises its `arguments` object somewhere. One definition for
 *  production (function.ts) and the lowerAsm fake. */
export function argumentsReifiedIn(instructions: readonly Instruction[]): boolean {
  return instructions.some((i) => i.name.startsWith("ReifyArguments"));
}
