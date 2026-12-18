// docs/specs/05-emitter.md §4–§7 — lowering of closures, generator objects and classes.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import type { Expr, Stmt } from "./ast.ts";
import { bin, call, id, lit } from "./ast.ts";
import type { LoweringContext } from "./lower-core.ts";
import { prop, R, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";

// ---------------------------------------------------------------------------

/**
 * The operand index that holds a nested function id, per closure-creating
 * opcode — the same operands the `CreateClosure`/`CreateGenerator`/class cases
 * below read. Exported so `emit/index.ts` can find, without duplicating the
 * table, *where* in a function a nested closure is created: a closure that
 * captures a loop-local environment is emitted inline at exactly that site, so
 * the site is an access to that environment's slot declarations.
 */
const CLOSURE_FN_OPERAND: ReadonlyMap<string, number> = new Map([
  ["CreateClosure", 2],
  ["CreateClosureLongIndex", 2],
  ["CreateGeneratorClosure", 2],
  ["CreateGeneratorClosureLongIndex", 2],
  ["CreateAsyncClosure", 2],
  ["CreateAsyncClosureLongIndex", 2],
  ["CreateGenerator", 2],
  ["CreateGeneratorLongIndex", 2],
  ["CreateBaseClass", 3],
  ["CreateBaseClassLongIndex", 3],
  ["CreateDerivedClass", 4],
  ["CreateDerivedClassLongIndex", 4],
]);

/** The nested function this instruction creates a closure/class for, if any. */
/** A class constructor at its `Create*Class` site: the function expression
 *  when spec 27 section 12 inlines it (a site that runs more than once per
 *  activation must make a fresh constructor each time, fixture 1080), else
 *  the hoisted declaration's name. */
function classCtorExpr(f: LoweringContext, fnId: number, offset: number): Expr {
  const inline = f.inlineClosure(fnId);
  if (inline !== undefined && inline.k === "func") return { k: "func", name: inline.name, params: inline.params, body: inline.body, ...(inline.classCtor === true ? { classCtor: true as const } : {}) };
  return id(f.closureName(fnId, offset));
}

export function closureFunctionId(insn: Instruction): number | undefined {
  const i = CLOSURE_FN_OPERAND.get(insn.name);
  if (i === undefined) return undefined;
  return insn.operands[i]?.value;
}

export function lowerClosures(f: LoweringContext, insn: Instruction, _index: number, _plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
// --- closures and generators ---------------------------------------------
  switch (name) {
    case "CreateClosure":
    case "CreateClosureLongIndex":
    case "CreateGeneratorClosure":
    case "CreateGeneratorClosureLongIndex":
    case "CreateAsyncClosure":
    case "CreateAsyncClosureLongIndex": {
      // §7.2.1: a generator/async *closure* is an ordinary closure. The shim
      // goes on `CreateGenerator`, at both eras.
      const inline = f.inlineClosure(V(insn, 2));
      if (inline !== undefined && inline.k === "func") {
        // Captures a loop-local environment, so the closure has to be created
        // *here* to see this iteration's bindings rather than being hoisted to
        // the top of the enclosing function.
        const fnExpr: Expr = { k: "func", name: inline.name, params: inline.params, body: inline.body };
        const boundInline = f.closureEnvView(V(insn, 2), insn.offset);
        // G2 closure factory created at its site: call the factory expression.
        if (f.closureFactory(V(insn, 2))) return setReg(out, V(insn, 0), call(fnExpr, [boundInline ?? lit("null")]));
        if (boundInline === undefined) return setReg(out, V(insn, 0), fnExpr);
        f.useHelper("__hbc_bind_env");
        return setReg(out, V(insn, 0), call(id("__hbc_bind_env"), [fnExpr, boundInline]));
      }
      const bound = f.closureEnvView(V(insn, 2), insn.offset);
      // G2 closure factory: a fresh function over a view of this site's environment.
      if (f.closureFactory(V(insn, 2))) return setReg(out, V(insn, 0), call(id(`_mk${V(insn, 2)}`), [bound ?? lit("null")]));
      if (bound !== undefined) {
        f.useHelper("__hbc_bind_env");
        return setReg(out, V(insn, 0), call(id("__hbc_bind_env"), [id(f.closureName(V(insn, 2), insn.offset)), bound]));
      }
      return setReg(out, V(insn, 0), id(f.closureName(V(insn, 2), insn.offset)));
    }
    case "CreateGenerator":
    case "CreateGeneratorLongIndex": {
      const inner = V(insn, 2);
      if (f.version >= 97) {
        f.useHelper("__hbc_makeGeneratorLowered");
        return setReg(out, V(insn, 0), call(id("__hbc_makeGeneratorLowered"), [id(f.closureName(inner, insn.offset))]));
      }
      f.useHelper("__hbc_makeGenerator");
      return setReg(out, V(insn, 0), call(id("__hbc_makeGenerator"), [id(f.closureName(inner, insn.offset)), f.thisExpr, f.argsExpr]));
    }
    case "CreateBaseClass":
    case "CreateBaseClassLongIndex": {
      // F24-3: hermesc's interpreter writes the prototype object to op1 first
      // and the constructor to op0 *last* ("Write the result last in case it
      // is the same register as the prototype", Interpreter-slowpaths.cpp),
      // so whenever a class has no instance members and the register
      // allocator aliases op0 == op1, the register ends up holding the
      // constructor, not the prototype. Mirror that: only materialise the
      // prototype into its own binding when it is a genuinely separate
      // register; when aliased, leave the register holding the constructor
      // and let any use of the aliased register read the constructor,
      // matching the VM. See docs/BUGS.md (class-ctor-proto-alias) and
      // docs/specs/passes/24-class-recover.md section 1.4/6.6.
      const fnId = V(insn, 3);
      const ctorReg = V(insn, 0);
      const protoReg = V(insn, 1);
      setReg(out, ctorReg, classCtorExpr(f, fnId, insn.offset));
      if (protoReg !== ctorReg) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
      return;
    }
    case "CreateDerivedClass":
    case "CreateDerivedClassLongIndex": {
      // Same aliasing hazard as CreateBaseClass above (F24-3): op0 (ctor) and
      // op1 (prototype) can be the same register. The real prototype object
      // still needs `Object.setPrototypeOf` applied to it -- that is a side
      // effect on the object itself, independent of which register holds it
      // -- so when aliased, address it via `<ctor>.prototype` (read lazily,
      // right before the register gets overwritten with the constructor)
      // instead of through a dedicated binding that would never be observed.
      const fnId = V(insn, 4);
      const superReg = RG(insn, 3);
      const ctorReg = V(insn, 0);
      const protoReg = V(insn, 1);
      const aliased = protoReg === ctorReg;
      const closure = classCtorExpr(f, fnId, insn.offset);
      const superClobbered = V(insn, 3) === ctorReg || V(insn, 3) === protoReg;
      if (superClobbered && closure.k !== "ident") {
        // An inline constructor (created at its site, spec 27 section 12)
        // must be evaluated once: hold it in the ctor register first. The
        // superclass operand is read into a temporary before that write.
        const sup = `__hbc_super${insn.offset}`;
        out.push({ k: "decl", kind: "let", names: [sup] });
        out.push({ k: "expr", expr: { k: "assign", target: id(sup), value: superReg } });
        setReg(out, ctorReg, closure);
        out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [R(ctorReg), id(sup)]) });
        out.push({
          k: "expr",
          expr: call(prop(id("Object"), "setPrototypeOf"), [prop(R(ctorReg), "prototype"), { k: "cond", test: bin("===", id(sup), lit("null")), then: lit("null"), else: prop(id(sup), "prototype") }]),
        });
        if (!aliased) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
        return;
      }
      if (superClobbered) {
        // The superclass operand is also a destination
        // (`CreateDerivedClass r4, r3, r2, r4, 3`, fixture 89): the VM reads
        // it before writing either result, so both links are made here,
        // through the closure's own binding, before any register is
        // written. `class-recover` recognises this pre-head pair
        // (docs/specs/passes/24-class-recover.md section 8).
        out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [closure, superReg]) });
        out.push({
          k: "expr",
          expr: call(prop(id("Object"), "setPrototypeOf"), [prop(closure, "prototype"), { k: "cond", test: bin("===", superReg, lit("null")), then: lit("null"), else: prop(superReg, "prototype") }]),
        });
        setReg(out, ctorReg, closure);
        if (!aliased) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
        return;
      }
      setReg(out, ctorReg, closure);
      out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [R(ctorReg), superReg]) });
      if (!aliased) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
      const protoTarget = aliased ? prop(R(ctorReg), "prototype") : R(protoReg);
      out.push({
        k: "expr",
        expr: call(prop(id("Object"), "setPrototypeOf"), [protoTarget, { k: "cond", test: bin("===", superReg, lit("null")), then: lit("null"), else: prop(superReg, "prototype") }]),
      });
      return;
    }
  }
  return UNHANDLED;
}
