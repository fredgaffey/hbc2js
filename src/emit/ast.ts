// docs/specs/05-emitter.md §2 — our own minimal JS node set (~30 kinds), not
// ESTree. Node names are kept ESTree-compatible in spirit so a spec 07 pass that
// wants a parser-based `check` can map them mechanically.
export type Expr =
  /**
   * A bare identifier. `global: true` marks a reference the decompiler
   * *deliberately* emitted as a proven global read (the `global-access` rung
   * folding `globalThis.print` -> `print`, EM-01 / scope-check.ts): such a
   * name is intentionally free of any module binding, so `checkBindings`
   * accepts it instead of raising `E_UNBOUND_IDENT`. An *unmarked* bare name
   * that is not in scope is still an emitter bug and still throws. Only a
   * global *read* is marked — a write or a `DeclareGlobalVar` keeps its
   * `globalThis.<name>` form (D14).
   */
  /**
   * `env` (land2-1213): set by the environment load/store lowering on a
   * closure-slot binding, so the printer knows a store to it is a
   * StoreToEnvironment rather than a free register move.
   */
  | { readonly k: "ident"; readonly name: string; readonly global?: true; readonly env?: true }
  /** A pre-rendered literal: number, string, bigint, boolean, null, undefined. */
  | { readonly k: "lit"; readonly text: string }
  | { readonly k: "this" }
  /** The current function's `arguments` object. */
  | { readonly k: "argumentsObject" }
  | { readonly k: "member"; readonly obj: Expr; readonly prop: Expr; readonly computed: boolean; readonly comment?: string }
  /**
   * F18 (docs/specs/passes/18-optional-chain.md §3): `obj?.prop` /
   * `obj?.[prop]` — the guarded member link of a `?.` chain. `obj`'s own
   * effects (including any earlier `optmember`/`optcall` link) always run;
   * `prop`'s read/access runs only when `obj` is not nullish. The printer
   * never re-parenthesises `obj` in a way that would break this scope
   * (`(a?.b).c` throws where `a?.b.c` does not).
   */
  | { readonly k: "optmember"; readonly obj: Expr; readonly prop: Expr; readonly computed: boolean }
  | {
      readonly k: "call";
      readonly callee: Expr;
      readonly args: readonly Expr[];
      /** Set only by `src/emit/lower.ts` on a `Reflect.apply(rF, rO, [...])`
       *  whose `rF = rO.m` read was NOT fused (spec 05 section 7.4: an
       *  observable instruction sits between the read and the call): lower has
       *  proved `rF` dead after this call and neither register written in
       *  between, so call-shape R3e may fuse once the order allows. */
      readonly methodRead?: true;
    }
  /** F18: `callee?.(args)` — the guarded call link. `thisIsBase` records
   *  that the call's receiver (`Reflect.apply`'s second argument in the
   *  bytecode form) was the callee's own base register, per §4 precondition
   *  5's `?.()` receiver rule; the printer does not need it (a bare
   *  `?.(...)` call never sets `this` from the printed source), but a
   *  future writer/checker step that needs to tell `a.b?.()` (this = `a`)
   *  from a detached call can use it. */
  | { readonly k: "optcall"; readonly callee: Expr; readonly args: readonly Expr[]; readonly thisIsBase: boolean }
  /**
   * F23-2 (docs/specs/passes/23-arguments-form-literal-forms.md section 2):
   * `fromRegExpTable` marks a `new RegExp(pattern, flags)` node built by
   * `literals.ts`'s `regExpExpr` from a `CreateRegExp` bytecode instruction's
   * string-table ids — the only provenance the `literal-forms` rung (L-R) may
   * rely on to raise it to a `/pattern/flags` literal. A genuine source-level
   * `new RegExp(...)` (no flag) is a real `RegExp` global read that a literal
   * would erase, so it must never be rewritten. Printing, `sameShape` and
   * `effectSequence` ignore the flag entirely: it changes no observable
   * behaviour by itself.
   */
  /**
   * `fromNewArray` marks the emitter's rendering of the `NewArray` /
   * `NewFastArray` opcode (`src/emit/lower.ts`): an INTRINSIC allocation of an
   * empty array of the given length, not a construct call on whatever
   * `globalThis.Array` happens to hold. A source-level `new Array(x)` compiles
   * to a global read plus `Construct` and never carries the flag. Only
   * `src/emit/iife-escape.ts` (spec 27 section 9, F1) reads it, to know the
   * statement runs no user code; printing, `sameShape` and `effectSequence`
   * ignore it, exactly as they ignore `fromRegExpTable`.
   */
  | { readonly k: "new"; readonly callee: Expr; readonly args: readonly Expr[]; readonly fromRegExpTable?: true; readonly fromNewArray?: true }
  /**
   * F23-3: a regex literal `/pattern/flags`, the `literal-forms` rung's (L-R)
   * sole writer output for a `fromRegExpTable` `new RegExp` node. `pattern`/
   * `flags` are the literal's raw source text (never re-escaped by the
   * printer — the rung itself computed the escaped form via
   * `new RegExp(p, f).source`). Printed at `PRIMARY` precedence: `/x/g.test(s)`
   * is valid JS with no parentheses needed as a member base.
   */
  | { readonly k: "regex"; readonly pattern: string; readonly flags: string }
  | { readonly k: "bin"; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr }
  | { readonly k: "logical"; readonly op: "&&" | "||" | "??"; readonly left: Expr; readonly right: Expr }
  | { readonly k: "unary"; readonly op: "!" | "-" | "+" | "~" | "typeof " | "void " | "delete "; readonly arg: Expr }
  /**
   * `define`: findings row 18 (putown-define-1221). The store is an own DATA
   * DEFINE in the VM (an object/array literal's element: `PutOwnByIndex`,
   * `DefineOwnInDenseArray`, `PutOwnByVal`, `PutNewOwnById`,
   * `PutOwnBySlotIdx` on a fresh object), not a [[Set]]: no accessor on
   * Array.prototype/Object.prototype may run. Passes see the ordinary
   * `o[k] = v` shape and fold it into a literal as before; a store that
   * survives unfolded prints as `__hbc_defineOwn(o, k, v)` (src/emit/print.ts),
   * whose helper `emitOne` pulls in only then (`hasOwnDefine`).
   */
  | { readonly k: "assign"; readonly target: Expr; readonly value: Expr; readonly define?: true }
  /**
   * `incdec` (incdec-1213): set only by the `Inc`/`Dec` lowering, whose
   * `test ? X ± 1n : +X ± 1` is the spec's ToNumeric-then-±1. The printer
   * renders an assignment or `let`/`var` init of such a node as prefix
   * `++`/`--` on the binding (`t = X; ++t`), which hermesc compiles back to
   * the one `Inc`/`Dec`; anywhere else the expansion prints as is.
   */
  | { readonly k: "cond"; readonly test: Expr; readonly then: Expr; readonly else: Expr; readonly incdec?: "++" | "--" }
  | { readonly k: "array"; readonly elements: readonly Expr[] }
  | { readonly k: "object"; readonly props: readonly (ObjectProp | SpreadProp)[] }
  | { readonly k: "seq"; readonly exprs: readonly Expr[] }
  /**
   * F17 (docs/specs/passes/17-spread-rest.md §3): `...arg`, valid only
   * inside an array literal's `elements`, a call/`new`'s `args`, or (as a
   * bare `Expr` there too — array/call `Expr[]` already admit any `Expr`).
   * Never a stand-alone statement or anywhere else; `parses` is the
   * backstop for a `spread` node the printer would emit somewhere illegal.
   */
  | { readonly k: "spread"; readonly arg: Expr }
  /**
   * F14 (docs/specs/passes/14-template-literal.md §3): `` `q0${e0}q1…` ``.
   * Invariant `quasis.length === exprs.length + 1`. Each `quasis[i]` is the
   * **raw** source text of the chunk — the printer emits it verbatim between
   * the backticks and `${`/`}` and escapes nothing, so whoever builds the
   * node (the `template-literal` rung's writer) owns escaping of `` ` ``,
   * `\` and `${`.
   */
  | { readonly k: "template"; readonly quasis: readonly string[]; readonly exprs: readonly Expr[] }
  /** F14: `` tag`…` `` — `quasi` is always a `k:"template"` node. */
  | { readonly k: "tagged"; readonly tag: Expr; readonly quasi: Expr }
  /**
   * D20 / docs/specs/passes/08-jsx-recovery.md §3: one React element,
   * `<tag attrs…>children…</tag>`. Exists only when the opt-in `jsx-recover`
   * rung ran (`--jsx`). `factory` records the exact element-creation call
   * the node stands for, so `jsxToCall` below is a bijection: the printer
   * lowers the node back to that call unless `PrintOptions.jsx` is set —
   * which is what keeps `parses`, `node --check` and every effect walker
   * honest about a tree that happens to hold JSX.
   */
  | {
      readonly k: "jsx";
      /** The type operand exactly as the call had it. */
      readonly tag: Expr;
      /** Presentation only: when `tag` is a register whose (kept, enclosing-
       *  list) definition provably holds a tag expression at the call, that
       *  expression — `<_e997_2.Text>` instead of `<r6>`. `jsxToCall` ignores it. */
      readonly tagDisplay?: Expr;
      readonly attrs: readonly JsxAttr[];
      readonly children: readonly JsxChild[];
      readonly selfClosing: boolean;
      readonly factory: JsxFactory;
    }
  /**
   * F16 (docs/specs/passes/16-destructure.md §3): `<pattern> = <source>`, the
   * `destructure` rung's sole writer output. `pattern`'s `pid` leaves are
   * assignment targets to already-declared registers (D14: never a fresh
   * binding), so this node is printed at assignment precedence and — in
   * statement position, when `pattern` is a `pobj` — parenthesised by the
   * printer's `expr` statement case, exactly like an object-pattern
   * assignment must be in real JS.
   */
  | { readonly k: "destructure"; readonly pattern: Pattern; readonly source: Expr }
  /**
   * F25-1 (docs/specs/passes/25-yield-async-recovery.md §2): a suspension.
   * `yield <arg>` / `yield* <arg>` / bare `yield` (`arg: null`); `await
   * <arg>`. Produced only by the `yield-recovery` / `async-recovery` rungs
   * when they collapse a generator group back into the `function*` /
   * `async function` it was lowered from. Never pure (`src/passes/ast.ts`'s
   * `isPure` returns false by default for both) and always an effect in
   * `effectSequence`: a suspension is observable and may never be reordered
   * past anything.
   */
  | { readonly k: "yield"; readonly arg: Expr | null; readonly delegate: boolean }
  | { readonly k: "await"; readonly arg: Expr }
  /**
   * F24-1 (docs/specs/passes/24-class-recover.md section 2): a recovered
   * `class` head. Built only by the `class-recover` rung; the emitter never
   * produces one. `members` is in *install order* -- the order the
   * `DefineOwnByVal`/`DefineOwnGetterSetterByVal` instructions ran in -- and
   * that order is load-bearing: it is what the rung's checker re-derives.
   * Nothing in `members` is evaluated at class-definition time except a
   * computed key and a field initialiser, which is what makes the rewrite
   * effect-neutral (see `effectSequence` in `src/passes/ast.ts`).
   */
  | {
      readonly k: "class";
      readonly name: string | null;
      readonly superClass: Expr | null;
      readonly members: readonly ClassMember[];
      /** NamedEvaluation (fixture 1975): with `name` null, the `.name` the
       *  bytecode gave the constructor when it is not an identifier (`"a-b"`
       *  from `{ "a-b": class {} }`). The printer writes the class as
       *  `{"a-b": class {...}}["a-b"]`, so the property key names it. */
      readonly nameAs?: string;
    }
  | {
      readonly k: "func";
      readonly name: string | null;
      readonly params: readonly Param[];
      readonly body: readonly Stmt[];
      /** A class constructor (header `prohibitInvoke: "call"`) that no rung
       *  raised into a `class`: the printer prints it as a constructor-only
       *  class so it keeps class semantics (fixture 1500). */
      readonly classCtor?: true;
      /** `true` only for the generator/async resume-dispatcher closure
       *  `emit/function.ts` returns from an `isOpcodeGeneratorBody` function
       *  (docs/BUGS.md, the `r3`/`r15` `E_UNBOUND_IDENT` family). Every other
       *  `k:"func"` node is a genuine Hermes `CreateClosure`, so it owns a
       *  separate, independently-numbered register file (Hermes restarts
       *  `r0` per function) — the invariant `src/passes/ast.ts`'s
       *  `IdentUses.nested` relies on to never follow a register name across
       *  a `func` boundary. This one closure is the sole exception: it is
       *  not a second Hermes function, it is the *same* frame's state
       *  machine re-entered on every resume, so it reads and writes the
       *  enclosing function's own registers directly (no env-slot capture).
       *  `countUses` (`src/passes/ast.ts`) must treat it as transparent —
       *  not a frame boundary — for every name, registers included, or a
       *  register whose only uses are inside this closure reads as dead and
       *  a framework step (`pruneRegisterDecls`) drops its declaration out
       *  from under a live read.
       */
      readonly sameFrame?: true;
      /** Arrows-as-arrows (design arrows-as-arrows.md section 3.1): a bytecode
       *  fact set only by `emit/function.ts` (`arrowEligible`) -- the Hermes
       *  function is non-constructible and never reads its own `this`,
       *  `arguments` or `new.target`, so it prints as `(p) => {...}`. Every
       *  pass that rebuilds a `func` spreads the node, so the mark survives. */
      readonly arrow?: true;
      /** F25-1: `function*` / `async function`. Set only by the spec-25
       *  rungs; an emitted Hermes closure never carries either. */
      readonly generator?: true;
      readonly async?: true;
    };

/** F24-1: one member of a recovered `class` body. `value` is `null` only for
 *  a `field` with no initialiser; for `method`/`get`/`set` it is the `func`
 *  expression the class-creation group installed. */
export interface ClassMember {
  readonly kind: "method" | "get" | "set" | "field";
  readonly static: boolean;
  readonly computed: boolean;
  readonly key: Expr;
  readonly value: Expr | null;
}

/** `name={value}` (a string `lit` value prints bare, `name="text"`, when it
 *  is JSX-safe), or `{...spread}`. `value: null` is the bare `name` (`true`)
 *  shorthand — the inverse maps it to `name: true`; the rung never emits it. */
export type JsxAttr = { readonly name: string; readonly value: Expr | null } | { readonly spread: Expr };

/** `{expr}`, or a string `lit` child the printer shows as bare text when it
 *  is JSX-safe — `lit` is the very literal node the call carried. */
export type JsxChild = { readonly k: "expr"; readonly expr: Expr } | { readonly k: "text"; readonly lit: Expr };

/**
 * How the element was created — enough to rebuild the call exactly.
 * `automatic` (`react/jsx-runtime`): `callee(type, config[, key, ...rest])`;
 * the config's props are `attrs` with the `children` field re-inserted at
 * index `childrenAt` (`null`: the config had no `children`), as the single
 * child (`childrenShape: "single"`, `jsx`) or an array of them (`"array"`,
 * `jsxs`); `rest` is `jsxDEV`'s trailing `isStaticChildren, source, self`.
 * `classic` (`createElement`): `callee(type, props, ...children)` — `key`/
 * `ref` stay ordinary attrs; `nullProps` is the literal `null`/`undefined`
 * node when the call passed no props object at all.
 */
export type JsxFactory =
  | { readonly runtime: "automatic"; readonly callee: Expr; readonly key: Expr | null; readonly childrenAt: number | null; readonly childrenShape: "single" | "array"; readonly rest: readonly Expr[] }
  | { readonly runtime: "classic"; readonly callee: Expr; readonly nullProps: Expr | null };

/**
 * The exact element-creation call a `jsx` node stands for (spec 08 §6's
 * inverse). Pure; every sub-expression is reused by reference, so a node
 * built from a call and lowered again is structurally identical to it.
 */
export function jsxToCall(e: Extract<Expr, { k: "jsx" }>): Extract<Expr, { k: "call" }> {
  const f = e.factory;
  const attrProps: ObjectProp[] = [];
  const spreads: Expr[] = [];
  for (const a of e.attrs) {
    if ("spread" in a) spreads.push(a.spread);
    else attrProps.push({ key: a.name, computed: false, value: a.value ?? { k: "lit", text: "true" } });
  }
  const childExprs = e.children.map((c) => (c.k === "expr" ? c.expr : c.lit));
  if (f.runtime === "automatic") {
    const props = [...attrProps];
    if (f.childrenAt !== null) {
      const children: Expr = f.childrenShape === "single" && childExprs.length === 1 ? childExprs[0]! : { k: "array", elements: childExprs };
      props.splice(f.childrenAt, 0, { key: "children", computed: false, value: children });
    }
    const config: Expr = spreads.length === 1 && props.length === 0 ? spreads[0]! : { k: "object", props };
    const args: Expr[] = [e.tag, config];
    if (f.key !== null || f.rest.length > 0) args.push(f.key ?? { k: "lit", text: "undefined" });
    args.push(...f.rest);
    return { k: "call", callee: f.callee, args };
  }
  const props: Expr = f.nullProps !== null ? f.nullProps : spreads.length === 1 && attrProps.length === 0 ? spreads[0]! : { k: "object", props: attrProps };
  return { k: "call", callee: f.callee, args: [e.tag, props, ...childExprs] };
}

/**
 * F15 (docs/specs/passes/15-default-params.md §3): a declared parameter.
 * `init` is a default value (`15-default-params`'s own rewrite target);
 * `rest` marks a rest element (`17-spread-rest`). Neither rung is required
 * to set either field — a plain parameter is `{name}`, nothing else.
 */
export interface Param {
  readonly name: string;
  readonly init?: Expr;
  readonly rest?: true;
}
export const p = (name: string): Param => ({ name });

/**
 * F16 §3: a destructuring pattern. `pid` names a register (always already
 * `let`-declared elsewhere in the function — this node never introduces a
 * binding, D14). Both `parr`/`pobj` recurse through `PatternElement`, so a
 * nested pattern (`{ nested: { deep } }`) is just a `pel.target` that is
 * itself a `pobj`/`parr`.
 */
export type Pattern = { readonly k: "pid"; readonly name: string } | { readonly k: "parr"; readonly elements: readonly PatternElement[] } | { readonly k: "pobj"; readonly props: readonly { readonly key: string; readonly value: PatternElement }[] };

/** One array element or object property value. `hole` is an elision
 *  (`[a, , b]`) — array patterns only, never a `pobj` prop value. `prest` is
 *  `...target`, at most one, always last (array rest: the destructure
 *  rung's own inline index-append loop; object rest: its 3-arg
 *  `copyDataProperties` — spec 16 §7's ownership table). */
export type PatternElement = { readonly k: "pel"; readonly target: Pattern; readonly init?: Expr } | { readonly k: "hole" } | { readonly k: "prest"; readonly target: Pattern };

export interface ObjectProp {
  readonly key: string; // identifier text, or a rendered literal when `computed`
  readonly computed: boolean;
  /** The computed key as an expression, when it is one (object-literal's
   *  `computedStoreOf` fold: `{[r12]: v}`). The printer renders THIS, not
   *  `key`, and the shared walks (`walk`/`mapExpr`/register use counts/
   *  var-naming's rename/EM-01) visit it, so a register in a key stays
   *  visible to every later rename. Before it existed the key lived only in
   *  the `key` string: bench 2026-11-24 found `{[r12]: v}` in the Ignite
   *  export after var-naming renamed r12's def to `key` (ReferenceError). */
  readonly keyExpr?: Expr;
  readonly value: Expr;
}

/** F17: `{...arg}` inside an object literal's `props` — object spread
 *  (`docs/specs/passes/17-spread-rest.md` H4). */
export interface SpreadProp {
  readonly k: "spreadProp";
  readonly arg: Expr;
}

export type BinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "**"
  | "=="
  | "!="
  | "==="
  | "!=="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&"
  | "|"
  | "^"
  | "<<"
  | ">>"
  | ">>>"
  | "instanceof"
  | "in";

/**
 * Bytecode origin of an emitted statement (docs/specs/05-emitter.md §16):
 * the half-open byte range `[start, end)`, relative to function `fn`, of the
 * ONE instruction the statement was lowered from — the same number
 * `src/disasm/print.ts` prints as `[@ N]`. Optional everywhere and never
 * inferred: a statement a later pass synthesised, or one that stands for
 * several blocks, has none. Set and read through `src/emit/origin.ts`'s
 * helpers (`withOrigin`/`originOf`), never written by hand.
 */
export interface Origin {
  /** The Hermes function the instruction belongs to. NOT always the function
   *  being printed: `emitModule` nests a child closure's body inside its
   *  parent's, and every function's offsets restart at 0, so a row without
   *  this field would silently point at the wrong instruction. */
  readonly fn: number;
  readonly start: number;
  readonly end: number;
}

export type Stmt =
  | { readonly k: "expr"; readonly expr: Expr; readonly origin?: Origin }
  | { readonly k: "decl"; readonly kind: "let" | "const" | "var"; readonly names: readonly string[]; readonly origin?: Origin }
  | { readonly k: "init"; readonly kind: "let" | "const" | "var"; readonly name: string; readonly value: Expr; readonly origin?: Origin }
  /** `elseIf` (spec 09 F11, src/passes/if-chain): the `else` arm was a chain
   *  link; print.ts renders `} else if (…) {` only when it is exactly one `if`. */
  | { readonly k: "if"; readonly test: Expr; readonly then: readonly Stmt[]; readonly else: readonly Stmt[]; readonly elseIf?: boolean; readonly origin?: Origin }
  /** `label: while (test) { … }`; `test` absent is `while (true)` (the M4 baseline, spec 04 §2). */
  | { readonly k: "while"; readonly label: string | null; readonly test?: Expr; readonly body: readonly Stmt[]; readonly origin?: Origin }
  /** `label: do { … } while (test);` — spec 07 loop-cond. */
  | { readonly k: "do-while"; readonly label: string | null; readonly test: Expr; readonly body: readonly Stmt[]; readonly origin?: Origin }
  /** `label: for (init; test; update) { … }` — spec 07 for-header. */
  | { readonly k: "for"; readonly label: string | null; readonly init: Expr | null; readonly test: Expr; readonly update: Expr | null; readonly body: readonly Stmt[]; readonly origin?: Origin }
  /** `label: for (const|let|var <left> in|of <right>) { … }` — spec 21 for-in/for-of. */
  | { readonly k: "for-in" | "for-of"; readonly label: string | null; readonly decl: "const" | "let" | "var" | null; readonly left: Expr; readonly right: Expr; readonly body: readonly Stmt[]; readonly origin?: Origin }
  | { readonly k: "labeled"; readonly label: string; readonly body: readonly Stmt[] }
  | { readonly k: "break"; readonly label: string | null; readonly origin?: Origin }
  | { readonly k: "continue"; readonly label: string | null; readonly origin?: Origin }
  | { readonly k: "return"; readonly arg: Expr | null; readonly origin?: Origin }
  | { readonly k: "throw"; readonly arg: Expr; readonly origin?: Origin }
  /** `param: null` prints `catch { }` (try-clean/try-shape §3.2, an unread
   *  catch binding — the emitter's own `Catch r = __exc` lowering still runs
   *  inside `handler`; only the surface binding name is dropped). */
  /** `hasCatch: false` prints no `catch` clause at all -- only `finally-dedup`
   *  (spec 30 section 3.2) sets it, because the synthesized handler it
   *  consumed *is* the `finally` body. `finalizer` is the recovered
   *  `finally { ... }` block, absent on every `try` no rung has folded. */
  | { readonly k: "try"; readonly block: readonly Stmt[]; readonly param: string | null; readonly handler: readonly Stmt[]; readonly hasCatch?: false; readonly finalizer?: readonly Stmt[] }
  | { readonly k: "switch"; readonly disc: Expr; readonly cases: readonly SwitchCase[]; readonly origin?: Origin }
  /** F25-1: `generator`/`async` mark a `function*` / `async function`
   *  declaration recovered by the spec-25 rungs. */
  | { readonly k: "func"; readonly name: string; readonly params: readonly Param[]; readonly body: readonly Stmt[]; readonly generator?: true; readonly async?: true; readonly classCtor?: true; readonly arrow?: true }
  /** F24-1: `class N ... { }` in declaration position. The `class-recover`
   *  rung emits an assignment of a `class` *expression* instead whenever the
   *  constructor value is held in a register; this node is the
   *  declaration form the AST owes the language. */
  | { readonly k: "classdecl"; readonly name: string; readonly value: Expr }
  | { readonly k: "directive"; readonly text: string }
  /**
   * `(function () { … })();` — the whole module's wrapper. Without it every
   * emitted `function _fnN` and every runtime helper becomes an own property of
   * the global object in a script context, which the equivalence checker's
   * `globals` trace record sees and reports as a divergence (correctly: the
   * original program does not define them).
   */
  | { readonly k: "iife"; readonly body: readonly Stmt[] }
  | { readonly k: "comment"; readonly text: string }
  /** Verbatim text — used only for the runtime helper prelude (§7). */
  | { readonly k: "raw"; readonly text: string };

export interface SwitchCase {
  /** null = `default:`. */
  readonly test: Expr | null;
  readonly body: readonly Stmt[];
}

// --- convenience constructors -------------------------------------------------

export const id = (name: string): Expr => ({ k: "ident", name });
/** A closure-environment slot binding (land2-1213: the printer must not double-store it). */
export const envId = (name: string): Expr => ({ k: "ident", name, env: true });
export const lit = (text: string): Expr => ({ k: "lit", text });
export const UNDEF: Expr = { k: "lit", text: "undefined" };
export const num = (v: number): Expr => ({ k: "lit", text: renderNumber(v) });
export const member = (obj: Expr, prop: Expr, computed: boolean): Expr => ({ k: "member", obj, prop, computed });
export const call = (callee: Expr, args: readonly Expr[]): Expr => ({ k: "call", callee, args });
export const bin = (op: BinaryOp, left: Expr, right: Expr): Expr => ({ k: "bin", op, left, right });
export const un = (op: "!" | "-" | "+" | "~" | "typeof " | "void " | "delete ", arg: Expr): Expr => ({ k: "unary", op, arg });
export const assign = (target: Expr, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target, value } });
/** An own data define printed in `o[k] = v` shape (the `define` flag above). */
export const defineAssign = (target: Expr, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target, value, define: true } });

/**
 * True when a flagged own define (`defineAssign`) survives in `fn`. A nested
 * function node in `done` (one `emitOne` already scanned) is skipped; every
 * other nested function is searched, since some are lowered inline without
 * an `emitOne` of their own (the v<=96 generator frame factory, constructs/26).
 * Generic over node fields, so a new node kind needs no case here.
 */
export function hasOwnDefine(fn: Stmt, done: WeakSet<object>): boolean {
  const seen = (v: unknown, root: boolean): boolean => {
    if (Array.isArray(v)) {
      for (const x of v) if (seen(x, false)) return true;
      return false;
    }
    if (v === null || typeof v !== "object") return false;
    const n = v as { readonly k?: unknown; readonly define?: unknown };
    if (n.k === "assign" && n.define === true) return true;
    if (!root && done.has(n)) return false;
    for (const key in n) {
      if (key === "origin") continue;
      if (seen((n as Record<string, unknown>)[key], false)) return true;
    }
    return false;
  };
  return seen(fn, true);
}

/** `NewObjectWithParent`'s parent operand as the VM resolves it:
 *  `p === null ? null : typeof p === "object" || typeof p === "function" ? p : Object.prototype`.
 *  The VM's rule is "is an object" (functions included, fnparent-1214,
 *  constructs/1043-1044); null is a null prototype, any other primitive
 *  Object.prototype. ctor-this and inline-new recognise this exact shape
 *  through `isNewObjectParentOf`, so the three never drift apart. */
/** ECMAScript's "Type(p) is Object" as an expression over `p` (read three
 *  times, so `p` must be a register/identifier): `typeof p === "object" &&
 *  p !== null || typeof p === "function"`. NOT `p instanceof Object`, which is
 *  false for an object whose prototype chain does not reach Object.prototype
 *  (Object.create(null), a `class extends null` instance) and consults a
 *  user-definable Object[Symbol.hasInstance] (fixture 1200). */
export function isObjectTest(p: Expr): Expr {
  const isObj: Expr = { k: "logical", op: "&&", left: bin("===", un("typeof ", p), lit('"object"')), right: bin("!==", p, lit("null")) };
  return { k: "logical", op: "||", left: isObj, right: bin("===", un("typeof ", p), lit('"function"')) };
}
export function newObjectParent(p: Expr): Expr {
  const isObj = { k: "logical", op: "||", left: bin("===", un("typeof ", p), lit('"object"')), right: bin("===", un("typeof ", p), lit('"function"')) } as const;
  return { k: "cond", test: bin("===", p, lit("null")), then: lit("null"), else: { k: "cond", test: isObj, then: p, else: member(id("Object"), lit("prototype"), false) } };
}
/** Whether `e` is `newObjectParent(p)` for a `p` accepted by `isP`. */
export function isNewObjectParentOf(e: Expr, isP: (e: Expr) => boolean): boolean {
  const isLit = (x: Expr, text: string): boolean => x.k === "lit" && x.text === text;
  const isTypeofIs = (x: Expr, text: string): boolean => x.k === "bin" && x.op === "===" && x.left.k === "unary" && x.left.op === "typeof " && isP(x.left.arg) && isLit(x.right, text);
  if (e.k !== "cond" || e.test.k !== "bin" || e.test.op !== "===" || !isP(e.test.left) || !isLit(e.test.right, "null") || !isLit(e.then, "null")) return false;
  const inner = e.else;
  if (inner.k !== "cond" || inner.test.k !== "logical" || inner.test.op !== "||") return false;
  if (!isTypeofIs(inner.test.left, '"object"') || !isTypeofIs(inner.test.right, '"function"') || !isP(inner.then)) return false;
  const f = inner.else;
  return f.k === "member" && !f.computed && f.obj.k === "ident" && f.obj.name === "Object" && isLit(f.prop, "prototype");
}

/** Deterministic, round-trippable rendering of a double. */
export function renderNumber(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  if (Object.is(v, -0)) return "-0";
  return String(v);
}
