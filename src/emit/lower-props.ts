// docs/specs/05-emitter.md §4–§7 — lowering of property access by id / value / index / slot / parent, private names.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, bin, call, defineAssign, id, lit, member, num, un } from "./ast.ts";
import { stringLiteral } from "./literals.ts";
import { quote } from "./names.ts";
import type { LoweringContext } from "./lower-core.ts";
import { defineProperty, DELBYID, GETBYID, prop, PUTBYID, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import { isFreshArrayReg, isFreshObjectReg, isLiteralUndefinedReg, isStaticPlainKeyReg, PARENT_LITERAL_OBJECT, regMayBeWrittenBy } from "./lower-regs.ts";
import { readsGlobalObject } from "./lower-regs.ts";
import type { BlockPlan } from "./lower-plan.ts";

export function lowerProps(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- properties ----------------------------------------------------------
  if (GETBYID.test(name)) {
    const dst = V(insn, 0);
    const obj = RG(insn, 1);
    const text = f.mod.strings.get(V(insn, 3));
    if (text === "HermesInternal" && (name.startsWith("Try") || readsGlobalObject(f, plan, index, V(insn, 1)))) {
      // A Hermes *host* object, not a program value: `hermesc` lowers template
      // literals to unconditional `HermesInternal.concat(...)` calls with no
      // fallback (43-template-literals v94 offset 0x1c), so decompiled output
      // that reads `globalThis.HermesInternal` cannot run anywhere but Hermes.
      // The prelude supplies the shim instead of touching the global object,
      // which would show up in the equivalence checker's `globals` record.
      // Only a read off the global object (a `TryGetById`, hermesc's global
      // variable read, or a register holding `GetGlobalObject`) is the host
      // object: any other
      // receiver's `HermesInternal` is an ordinary property (export-boot apps,
      // Expensify: `RN_GLOBAL_OBJ.HermesInternal.enablePromiseRejectionTracker`
      // read the shim, which has none; construct 450).
      f.useHelper("__hbc_HermesInternal");
      return setReg(out, dst, id("__hbc_HermesInternal"));
    }
    if (name.startsWith("Try")) {
      // "Get an object property by string table index, **or throw if not
      // found**" — the global-variable read. Reproduced faithfully, with
      // Hermes's own message rather than Node's.
      out.push({
        k: "if",
        test: un("!", bin("in", lit(quote(text)), obj)),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit(quote(`Property '${text}' doesn't exist`))] } }],
        else: [],
      });
    }
    return setReg(out, dst, prop(obj, text));
  }
  if (PUTBYID.test(name)) {
    const text = f.mod.strings.get(V(insn, 3));
    if (name.startsWith("Try")) {
      // `TryPutById`: hermesc's strict-mode write of an undeclared global
      // (`x = v` with no `x` binding) -- store, or throw a ReferenceError if
      // the property does not exist. The same guard as `TryGetById`'s, at
      // the store (the value is already evaluated); a plain `G.x = v` would
      // create the global instead (huntf-1214, fixture 1191).
      out.push({
        k: "if",
        test: un("!", bin("in", lit(quote(text)), RG(insn, 0))),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit(quote(`Property '${text}' doesn't exist`))] } }],
        else: [],
      });
    }
    out.push(assign(prop(RG(insn, 0), text), RG(insn, 1)));
    return;
  }
  if (DELBYID.test(name)) {
    return setReg(out, V(insn, 0), un("delete ", prop(RG(insn, 1), f.mod.strings.get(V(insn, 2)))));
  }

  switch (name) {
    case "GetByVal":
      return setReg(out, V(insn, 0), member(RG(insn, 1), RG(insn, 2), true));
    case "GetByIndex":
      return setReg(out, V(insn, 0), member(RG(insn, 1), num(V(insn, 2)), true));
    case "PutByVal":
    case "PutByValLoose":
    case "PutByValStrict":
      out.push(assign(member(RG(insn, 0), RG(insn, 1), true), RG(insn, 2)));
      return;
    case "DelByVal":
    case "DelByValLoose":
    case "DelByValStrict":
      return setReg(out, V(insn, 0), un("delete ", member(RG(insn, 1), RG(insn, 2), true)));
    case "GetByIdWithReceiverLong":
      return setReg(out, V(insn, 0), call(prop(id("Reflect"), "get"), [RG(insn, 1), lit(quote(f.mod.strings.get(V(insn, 4)))), RG(insn, 3)]));
    case "GetByValWithReceiver":
      return setReg(out, V(insn, 0), call(prop(id("Reflect"), "get"), [RG(insn, 1), RG(insn, 2), RG(insn, 3)]));
    case "PutByValWithReceiver":
      out.push({ k: "expr", expr: call(prop(id("Reflect"), "set"), [RG(insn, 0), RG(insn, 1), RG(insn, 2), RG(insn, 3)]) });
      return;
    case "PutNewOwnById":
    case "PutNewOwnByIdLong":
    case "PutNewOwnByIdShort":
    case "DefineOwnById":
    case "DefineOwnByIdLong": {
      const key = f.mod.strings.get(V(insn, insn.operands.length - 1));
      // A define, not a [[Set]]: `o.__proto__ = v` would run the
      // Object.prototype setter (a `__proto__() {}` method or a computed
      // `["__proto__"]` key), and on a `{__proto__: P, a: v}` literal `o.a = v`
      // would run P's setter `a` or throw on a getter-only `a` (hunt5-1214,
      // constructs/1040 and 1041). An all-true defineProperty the
      // object-literal pass can fold back into a key.
      // Any receiver other than a fresh `{}`/buffer literal is a define too:
      // a v98/v99 class field is `DefineOwnById` on `this`, and `this.x = v`
      // would run a base-class setter `x` or throw on a getter-only `x`
      // (huntq-1214, constructs/1280).
      if (key === "__proto__" || !isFreshObjectReg(f, plan, index, V(insn, 0)) || regMayBeWrittenBy(f, plan, index, V(insn, 0), (ins) => PARENT_LITERAL_OBJECT.has(ins.name))) {
        out.push(defineProperty(RG(insn, 0), lit(quote(key)), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], true));
        return;
      }
      // A fresh literal's own define (findings row 18): `ast.ts` `define`.
      f.noteOwnDefine?.();
      out.push(defineAssign(prop(RG(insn, 0), key), RG(insn, 1)));
      return;
    }
    case "PutNewOwnNEById":
    case "PutNewOwnNEByIdLong":
      // Writable, like the VM's non-enumerable new own property (fixture 396).
      out.push(defineProperty(RG(insn, 0), lit(quote(f.mod.strings.get(V(insn, 2)))), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], false));
      return;
    case "PutOwnByIndex":
    case "PutOwnByIndexL":
    case "DefineOwnByIndex":
    case "DefineOwnByIndexL":
    case "DefineOwnInDenseArray":
    case "DefineOwnInDenseArrayL":
      // An array/object literal element: an own define, never a [[Set]] that
      // would run an Array.prototype index accessor (findings row 18,
      // constructs/932). Prints `o[i] = v` only once folded into a literal.
      f.noteOwnDefine?.();
      out.push(defineAssign(member(RG(insn, 0), num(V(insn, 2)), true), RG(insn, 1)));
      return;
    case "PutOwnByVal":
    case "DefineOwnByVal": {
      const enumerable = V(insn, 3) !== 0;
      // `o[k] = v` is a [[Set]]; PutOwnByVal is a define. The two agree only
      // when the key is statically known not to be "__proto__" (the
      // Object.prototype.__proto__ setter) AND the object is a fresh
      // `NewObject`/`NewObjectWithBuffer` (no parent whose setters a [[Set]]
      // would run), or the object is a fresh array literal (spread tail). Anything else -- a dynamic key, a static "__proto__"
      // key, or a `NewObjectWithParent` object -- is an all-true
      // Object.defineProperty, which the object-literal pass folds back into
      // a computed `{[k]: v}` key whenever the store belongs to a literal
      // being built (adversarial-1110, constructs/351 and 770).
      if (enumerable && (isFreshArrayReg(f, plan, index, V(insn, 0)) || (isStaticPlainKeyReg(f, plan, index, V(insn, 2)) && isFreshObjectReg(f, plan, index, V(insn, 0))))) {
        // Still a define (findings row 18, constructs/1976 and 1977).
        f.noteOwnDefine?.();
        out.push(defineAssign(member(RG(insn, 0), RG(insn, 2), true), RG(insn, 1)));
        return;
      }
      if (enumerable) {
        out.push(defineProperty(RG(insn, 0), RG(insn, 2), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], true));
        return;
      }
      // The VM defines with getDefaultNewPropertyFlags() minus enumerable:
      // writable and configurable stay true (a class method can be
      // re-assigned; export-boot L4, fixture 396).
      out.push(defineProperty(RG(insn, 0), RG(insn, 2), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], false));
      return;
    }
    case "PutOwnGetterSetterByVal":
    case "DefineOwnGetterSetterByVal": {
      const enumerable = V(insn, 4) !== 0;
      // The VM (`caseDefineOwnGetterSetterByVal`) sets only the half whose
      // operand is not `undefined` and leaves the other half of an existing
      // accessor alone. Static Hermes (v98/v99) relies on that: a class
      // `get v(){}` / `set v(x){}` pair is two instructions, each with the
      // other half a literal-`undefined` register (58-class-accessor-pair-split
      // fn#0: `LoadConstUndefined r1; … r5, r4, r3, r1; … r5, r4, r1, r3`).
      // A full `{get, set}` descriptor each time would make the second clobber
      // the first, so a half that is statically a literal `undefined` is left
      // out of the descriptor — `Object.defineProperty` without that key keeps
      // the existing half, exactly the VM's semantics (docs/BUGS.md,
      // CONSOLIDATION 26). Object-literal pairs merge into one instruction at
      // every version, so both halves stay defined there.
      const entries: { key: string; value: Expr }[] = [];
      if (!isLiteralUndefinedReg(f, plan, index, V(insn, 2))) entries.push({ key: "get", value: RG(insn, 2) });
      if (!isLiteralUndefinedReg(f, plan, index, V(insn, 3))) entries.push({ key: "set", value: RG(insn, 3) });
      out.push(defineProperty(RG(insn, 0), RG(insn, 1), entries, enumerable));
      return;
    }
    case "PutOwnBySlotIdx":
    case "PutOwnBySlotIdxLong": {
      const key = f.shapeKeyFor(V(insn, 0), V(insn, 2), insn.offset);
      // A fresh literal's slot store is an own define (findings row 18).
      f.noteOwnDefine?.();
      out.push(defineAssign(prop(RG(insn, 0), key), RG(insn, 1)));
      return;
    }
    case "GetOwnBySlotIdx":
    case "GetOwnBySlotIdxLong":
      return setReg(out, V(insn, 0), prop(RG(insn, 1), f.shapeKeyFor(V(insn, 1), V(insn, 2), insn.offset)));
    case "LoadParentNoTraps":
    case "TypedLoadParent":
      return setReg(out, V(insn, 0), call(prop(id("Object"), "getPrototypeOf"), [RG(insn, 1)]));
    case "TypedStoreParent":
      out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [RG(insn, 1), RG(insn, 0)]) });
      return;
  }

  // --- private names (class private fields) --------------------------------
  switch (name) {
    // privwm-1213 (docs/BUGS.md 2026-11-10 review-1110 iife/private): a
    // private name is one WeakMap (`__hbc_privName`), not a symbol-keyed
    // property, so a Proxy's traps never run, a non-extensible object still
    // gets stamped and reflection never lists it -- the VM's behaviour
    // (spec 24 section 1.7). `private-fields` folds these helper calls back
    // to `#x` syntax wherever it can.
    case "CreatePrivateName":
      f.useHelper("__hbc_privName");
      return setReg(out, V(insn, 0), call(id("__hbc_privName"), [stringLiteral(f.mod, V(insn, 1))]));
    case "AddOwnPrivateBySym":
      // The vendored doc comment reads "Arg1[Arg2] = Arg3", but the bytecode
      // says otherwise: 35-class-private-fields v99 function #1 emits
      // `LoadConstUndefined r0; AddOwnPrivateBySym r1, r0, r3` with r3 holding
      // the private name loaded from the environment and r0 the initial value.
      // The order is (object, value, symbol), matching its Put/Get siblings.
      f.useHelper("__hbc_privAdd");
      out.push({ k: "expr", expr: call(id("__hbc_privAdd"), [RG(insn, 0), RG(insn, 2), RG(insn, 1)]) });
      return;
    case "PutOwnPrivateBySym":
      // "Arg1[Arg4] = Arg2" (Arg3 is a cache index). Throws when the object
      // lacks the field or is a primitive (review-1110, fixture 342).
      f.useHelper("__hbc_privSet");
      out.push({ k: "expr", expr: call(id("__hbc_privSet"), [RG(insn, 0), RG(insn, 3), RG(insn, 1)]) });
      return;
    case "GetOwnPrivateBySym":
      // "Arg1 = Arg2[Arg4]" (Arg3 is a cache index). Throws when absent or
      // on a primitive base (review-1110, fixture 342).
      f.useHelper("__hbc_privGet");
      return setReg(out, V(insn, 0), call(id("__hbc_privGet"), [RG(insn, 1), RG(insn, 3)]));
    case "PrivateIsIn":
      // A non-object right operand throws a TypeError ("right operand of
      // 'in' is not an object", Hermes `Interpreter::casePrivateIsIn`;
      // review-1109-2, fixture 201); otherwise a plain brand test.
      f.useHelper("__hbc_privIn");
      return setReg(out, V(insn, 0), call(id("__hbc_privIn"), [RG(insn, 2), RG(insn, 1)]));
  }
  return UNHANDLED;
}
