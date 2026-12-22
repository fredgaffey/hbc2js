// docs/specs/05-emitter.md §2 — the in-house printer. Byte-stable output, no
// dependency, explicit precedence so parentheses are added exactly where needed.
import type { ClassMember, Expr, Origin, Param, Pattern, PatternElement, Stmt } from "./ast.ts";
import { originOf } from "./origin.ts";
import { quote } from "./names.ts";
import { jsxToCall } from "./ast.ts";
import { workCounters } from "../util/work-counters.ts";
import { arrowDemotion, arrowListDemotions, FN_PLACEHOLDER } from "./arrow-form.ts";

/** F16 §3: render a pattern. `hole` prints as an empty slot (a run of them
 *  is what gives `[a, , b]` its double comma — handled by the caller joining
 *  on `", "` around an empty string, same as `array`'s own elision story). */
function renderPattern(p: Pattern): string {
  switch (p.k) {
    case "pid":
      return p.name;
    case "parr":
      // A trailing hole needs its own comma: `[a, ,]` steps the iterator
      // twice, `[a, ]` (== `[a]`) only once (destr-1130).
      return `[${p.elements.map(renderPatternElement).join(", ")}${p.elements.length > 0 && p.elements[p.elements.length - 1]!.k === "hole" ? "," : ""}]`;
    case "pobj":
      return `{${p.props.map((prop) => renderProp(prop.key, prop.value)).join(", ")}}`;
  }
}

function renderPatternElement(el: PatternElement): string {
  switch (el.k) {
    case "hole":
      return "";
    case "prest":
      return `...${renderPattern(el.target)}`;
    case "pel":
      return renderPattern(el.target) + (el.init !== undefined ? ` = ${expr(el.init, ASSIGNMENT)}` : "");
  }
}

function renderProp(key: string, value: PatternElement): string {
  if (value.k === "prest") return renderPatternElement(value);
  // Shorthand (`{ a }` / `{ a = 1 }`) exactly when the value is a bare `pid`
  // with the same name as the key — the common case (a plain or defaulted
  // property, un-renamed).
  if (value.k === "pel" && value.target.k === "pid" && value.target.name === key) {
    return value.init !== undefined ? `${key} = ${expr(value.init, ASSIGNMENT)}` : key;
  }
  return `${key}: ${renderPatternElement(value)}`;
}

/** F15: `(a, b = 1, ...rest)` — a defaulted parameter's `init` is printed at
 *  assignment precedence, so a `k:"seq"` default parenthesises itself
 *  (`(a = (f(), 1))`) exactly as an assignment's RHS does. */
function paramList(params: readonly Param[]): string {
  return params.map((x) => (x.rest === true ? "..." : "") + x.name + (x.init !== undefined ? ` = ${expr(x.init, ASSIGNMENT)}` : "")).join(", ");
}

// Higher binds tighter. Matches the ECMAScript grammar's operator table.
const PRIMARY = 21;
const MEMBER = 20;
const UNARY = 16;
const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  "**": 15,
  "*": 14,
  "/": 14,
  "%": 14,
  "+": 13,
  "-": 13,
  "<<": 12,
  ">>": 12,
  ">>>": 12,
  "<": 11,
  ">": 11,
  "<=": 11,
  ">=": 11,
  instanceof: 11,
  in: 11,
  "==": 10,
  "!=": 10,
  "===": 10,
  "!==": 10,
  "&": 9,
  "^": 8,
  "|": 7,
  "&&": 6,
  "||": 5,
  "??": 5,
};
const CONDITIONAL = 4;
const ASSIGNMENT = 3;
const SEQUENCE = 2;

function precedence(e: Expr): number {
  // An arrow is an AssignmentExpression, not a primary one: `(() => 1)()`.
  if (e.k === "func" && e.arrow === true && exprArrowForm(e)) return ASSIGNMENT;
  switch (e.k) {
    case "ident":
    case "lit":
    case "this":
    case "argumentsObject":
    case "array":
    case "object":
    case "func":
    case "class": // F24-1: a class expression is a primary expression
    case "spread": // F17: never wrapped in parens by `expr()`; ASSIGNMENT is a safe lower bound
    case "template": // F14: a template literal is a primary expression
    case "jsx": // D20: a JSX element is a primary expression (and so is the call it lowers to, at MEMBER — PRIMARY is the safe lower bound for both renderings)
    case "regex": // F23-3: `/x/g.test(s)` never parenthesises the literal as a member base
      return PRIMARY;
    case "member":
    case "optmember": // F18: same precedence as `member` — a chain never parenthesises an inner link
    case "call":
    case "optcall": // F18: same precedence as `call`
    case "new":
    case "tagged": // F14: member/call level, so `(a + b)`x`` parenthesises its tag
      return MEMBER;
    case "unary":
      return UNARY;
    case "bin":
    case "logical":
      return BINARY_PRECEDENCE[e.op] ?? 1;
    case "cond":
      return CONDITIONAL;
    case "assign":
      return e.define === true && e.target.k === "member" ? MEMBER : ASSIGNMENT; // a define prints as a `__hbc_defineOwn(...)` call
    case "destructure": // F16: printed at assignment precedence, like `assign`
    case "yield": // F25-1: `yield` binds looser than every operator; assignment level
      return ASSIGNMENT;
    case "await": // F25-1: a unary operator
      return UNARY;
    case "seq":
      return SEQUENCE;
  }
}

export interface PrintOptions {
  readonly indent: string;
  /** D20 (`--jsx`): render a `jsx` node as JSX. Default `false`: lower it
   *  back to its element-creation call (`jsxToCall`) — runnable JS. */
  readonly jsx?: boolean;
  /** Arrows-as-arrows: called for every arrow-marked `func` printed as
   *  `function` instead (the emitter counts these as `W_ARROW_DEMOTED`). */
  readonly onArrowDemoted?: (name: string | null, reason: string) => void;
  /**
   * P2.1 §2.7 range-recording hook: called once per statement-level
   * `k:"func"` node actually printed (module factories + hoisted `_fnN`
   * children, at any nesting depth — the vast majority of closures,
   * `src/split/index.ts`'s own "hoisted siblings" form), with the 1-based
   * start/end line *within this `printProgram` call's own returned text*
   * (the caller adds whatever header lines it prepends before the text it
   * writes to disk, e.g. `src/split/index.ts`'s module-comment line).
   * Since §16.2's sentinel landed it is ALSO invoked for the inline
   * function-*expression* form (loop-local closures, `src/emit/index.ts`'s
   * `inlineFunctions` — printed via `render()`'s own `"func"` case, a
   * separate text build spliced into the middle of an enclosing line), whose
   * start line is recovered honestly from where that splice actually landed;
   * its end line is the line its closing brace is on, shared with the rest of
   * the enclosing statement (`});`). An ANONYMOUS inline function still gets
   * no row: `ranges.jsonl` keys on the `_fnN` name, and a range naming nothing
   * is not a fact a caller can use. `ranges.jsonl` only ever states what was
   * actually observed (docs/specs/10-artifact-format.md §0's truth rule).
   */
  readonly onFunctionRange?: (name: string, startLine: number, endLine: number) => void;
  /**
   * §16 source<->disasm alignment: called once per printed statement that
   * carries a bytecode origin (`src/emit/origin.ts`), with the 1-based line —
   * within this `printProgram` call's own returned text — on which that
   * statement's first character sits. Statements without an origin are simply
   * not reported; the map is honest-partial by design, never inferred.
   * Purely observational: the returned text is byte-identical with and
   * without this hook (asserted in `tests/gate/emit/line-map.test.ts`).
   */
  readonly onStmtLine?: (line: number, origin: Origin) => void;
}

/** `PrintOptions.jsx` for the `printProgram` call in flight — expressions
 *  render through module-level `expr`/`render`, which take no options. */
let jsxOutput = false;

/** Statement-level `k:"func"` marks collected for the `printProgram` call in
 *  flight, as `[startIdx, endIdxExclusive)` into that call's own `out` array
 *  (see `printProgram`'s post-pass, which converts these to physical line
 *  numbers in one linear scan once the array is complete — avoids an O(n^2)
 *  rescan per function in bundles with thousands of them, e.g. rn-template). */
let funcMarks: Array<{ readonly name: string; readonly startIdx: number; readonly endIdxExclusive: number }> | undefined;

/** §16 statement-origin marks for the `printProgram` call in flight, as an
 *  index into that call's own `out` array (converted to a physical line by the
 *  same prefix-sum post-pass `funcMarks` uses). */
let originMarks: Array<{ readonly idx: number; readonly origin: Origin }> | undefined;

/** §16.2 — the inline-function-expression sentinel. An expression-level
 *  `k:"func"` prints its body into its OWN array and is then spliced into the
 *  middle of an enclosing `out` entry, so at collection time it cannot know
 *  which physical line its `{` will land on. It therefore records its inner
 *  marks as lines *relative to its own text* and prefixes that text with
 *  `\uE000<id base-36>\uE001` — a private-use marker containing no newline, so
 *  it perturbs no line count. `printProgram`'s post-pass finds each sentinel,
 *  reads off the absolute line it sits on, rebases that record's marks onto it,
 *  and STRIPS the sentinels before the text is returned. Nested inline
 *  functions compose for free: a child's sentinel travels up inside its
 *  parent's text and is resolved by the same single top-level scan. Inserted
 *  only while a hook is live (`inlineRecords !== undefined`), so a hookless
 *  print pays nothing and returns byte-identical text. */
const SENTINEL_OPEN = "\uE000";
const SENTINEL_CLOSE = "\uE001";

interface InlineRecord {
  readonly marks: ReadonlyArray<{ readonly relLine: number; readonly origin: Origin }>;
  readonly ranges: ReadonlyArray<{ readonly name: string; readonly relStart: number; readonly relEnd: number }>;
}

/** Inline-function records for the `printProgram` call in flight, indexed by
 *  the id written into the sentinel. `undefined` when no hook is set. */
let inlineRecords: InlineRecord[] | undefined;

function countNewlines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

/** Per-statement printed-lines memo for `printParseCheckSource`, keyed by
 *  statement identity; each entry remembers the depth it was printed at.
 *  Live (non-`undefined`) ONLY inside a `printParseCheckSource` call, where
 *  the print is "plain": `jsxOutput` false, no `funcMarks`/`originMarks`/
 *  `inlineRecords` collection, two-space indent. In that mode
 *  `printStmt(s, depth)` pushes lines that are a pure function of `(s, depth)`
 *  — the only other module state it reads, `curDepth`, it sets itself — so
 *  the cached lines are byte-identical to a fresh print. Every other entry
 *  point (`printProgram`) switches it off for its duration. */
let plainLineMemo: WeakMap<Stmt, { readonly depth: number; readonly lines: readonly string[] }> | undefined;
const plainLineMemoStore = new WeakMap<Stmt, { readonly depth: number; readonly lines: readonly string[] }>();
let plainLineMisses = 0;
/** Counted work: statements `printParseCheckSource` printed afresh (memo misses, the wrapper included). */
export function _plainLineMissesForTests(): number {
  return plainLineMisses;
}

/** The exact text `printProgram` returns for the stage-B parse guard's
 *  throwaway wrapper `function _hbc2js_parses_check() { …stmts }` under
 *  default options, reusing each unchanged statement's printed lines across
 *  calls (statements are immutable and the driver's `spliceList` keeps every
 *  untouched sibling's identity). Byte-identity with `printProgram` is
 *  asserted in `tests/gate/passes/parse-guard-memo.test.ts`. */
export function printParseCheckSource(stmts: readonly Stmt[]): string {
  const out: string[] = [];
  const saved = [jsxOutput, funcMarks, originMarks, inlineRecords, plainLineMemo] as const;
  jsxOutput = false;
  funcMarks = undefined;
  originMarks = undefined;
  inlineRecords = undefined;
  plainLineMemo = plainLineMemoStore;
  try {
    printStmt({ k: "func", name: "_hbc2js_parses_check", params: [], body: stmts }, 0, out, { indent: "  " });
  } finally {
    [jsxOutput, funcMarks, originMarks, inlineRecords, plainLineMemo] = saved;
  }
  return out.join("\n") + "\n";
}

export function printProgram(body: readonly Stmt[], opts: PrintOptions = { indent: "  " }): string {
  const out: string[] = [];
  const savedJsx = jsxOutput;
  const savedMarks = funcMarks;
  const savedOrigins = originMarks;
  const savedInline = inlineRecords;
  const savedMemo = plainLineMemo;
  const savedSink = arrowSink;
  arrowSink = opts.onArrowDemoted;
  plainLineMemo = undefined;
  const savedDeclSafe = classCtorDeclSafe;
  const collecting = opts.onFunctionRange !== undefined || opts.onStmtLine !== undefined;
  jsxOutput = opts.jsx === true;
  funcMarks = opts.onFunctionRange !== undefined ? [] : undefined;
  originMarks = opts.onStmtLine !== undefined ? [] : undefined;
  inlineRecords = collecting ? [] : undefined;
  const savedList = listDemotions;
  try {
    // The top level is a statement list like any body: `classCtorDeclSafe`
    // follows it (printBody), never a value left over from the previous
    // print -- fn-naming's check prints `before` and `after` and compares (also fix-globalcls-1221 findings row 16: a
    // `classCtor` declaration's form follows its own position in `body`).
    // The program list is a statement list too (arrows-1214): a top-level
    // arrow after an executable statement would lose `function` hoisting (TDZ).
    bodyParams = [];
    bodyInSwitch = false;
    printBody(body, 0, out, opts);
    if (collecting) {
      // Prefix sum: `lineStart[i]` = 1-based physical line of `out[i]`'s
      // first character (§2.7's line-tracking hook, see `PrintOptions` doc).
      // The same single scan resolves — and removes — every inline-function
      // sentinel (§16.2), so the returned text is unchanged by the hook.
      const records = inlineRecords!;
      const sentinelLine: number[] = new Array(records.length).fill(0);
      const lineStart: number[] = new Array(out.length + 1);
      lineStart[0] = 1;
      for (let i = 0; i < out.length; i++) {
        const s = out[i]!;
        let newlines: number;
        if (records.length > 0 && s.indexOf(SENTINEL_OPEN) >= 0) {
          const parts: string[] = [];
          let pos = 0;
          newlines = 0;
          for (;;) {
            const at = s.indexOf(SENTINEL_OPEN, pos);
            if (at < 0) break;
            const close = s.indexOf(SENTINEL_CLOSE, at + 1);
            if (close < 0) break; // cannot happen: the pair is written together
            const head = s.slice(pos, at);
            parts.push(head);
            newlines += countNewlines(head);
            const id = Number.parseInt(s.slice(at + 1, close), 36);
            // A record whose text was printed twice (or not at all) cannot be
            // tied to one line: `-1` drops it rather than guess (truth rule).
            sentinelLine[id] = sentinelLine[id] === 0 ? lineStart[i]! + newlines : -1;
            pos = close + 1;
          }
          const tail = s.slice(pos);
          parts.push(tail);
          newlines += countNewlines(tail);
          out[i] = parts.join("");
        } else {
          newlines = countNewlines(s);
        }
        lineStart[i + 1] = lineStart[i]! + 1 + newlines;
      }
      if (funcMarks !== undefined && opts.onFunctionRange !== undefined) for (const m of funcMarks) opts.onFunctionRange(m.name, lineStart[m.startIdx]!, lineStart[m.endIdxExclusive - 1]!);
      if (originMarks !== undefined && opts.onStmtLine !== undefined) for (const m of originMarks) if (m.idx < out.length) opts.onStmtLine(lineStart[m.idx]!, m.origin);
      // Inline-function rows last: a record's own lines are relative to its
      // text, whose first line is the line its sentinel was found on.
      for (let id = 0; id < records.length; id++) {
        const base = sentinelLine[id]!;
        if (base <= 0) continue;
        const r = records[id]!;
        if (opts.onStmtLine !== undefined) for (const m of r.marks) opts.onStmtLine(base + m.relLine - 1, m.origin);
        if (opts.onFunctionRange !== undefined) for (const g of r.ranges) opts.onFunctionRange(g.name, base + g.relStart - 1, base + g.relEnd - 1);
      }
    }
  } finally {
    jsxOutput = savedJsx;
    funcMarks = savedMarks;
    originMarks = savedOrigins;
    inlineRecords = savedInline;
    plainLineMemo = savedMemo;
    classCtorDeclSafe = savedDeclSafe;
    arrowSink = savedSink;
    listDemotions = savedList;
  }
  return out.join("\n") + "\n";
}

/** JSX text/attribute-string safety: printed bare, the text must read back
 *  as exactly the literal — no braces/angles (children), no quote/entity
 *  (`&` starts one), no newline (JSX trims lines), no edge whitespace. */
function jsxSafeText(lit: Expr, where: "child" | "attr"): string | null {
  if (lit.k !== "lit" || !lit.text.startsWith('"')) return null;
  let value: unknown;
  try {
    value = JSON.parse(lit.text);
  } catch {
    return null;
  }
  if (typeof value !== "string" || value.length === 0) return null;
  if (/[\n\r\t"&\\]|[^\x20-\x7e]/.test(value)) return null;
  if (where === "child" && (/[{}<>]/.test(value) || value !== value.trim())) return null;
  return value;
}

function renderJsx(e: Extract<Expr, { k: "jsx" }>): string {
  const shown = e.tagDisplay ?? e.tag;
  const tag = shown.k === "lit" ? (jsxSafeText(shown, "attr") ?? shown.text) : expr(shown, MEMBER);
  const attr = (name: string, value: Expr | null): string => {
    if (value === null) return ` ${name}`;
    const text = jsxSafeText(value, "attr");
    return text !== null ? ` ${name}="${text}"` : ` ${name}={${expr(value, 0)}}`;
  };
  // The automatic runtime's key is the call's 3rd argument, shown first.
  const key = e.factory.runtime === "automatic" && e.factory.key !== null ? [attr("key", e.factory.key)] : [];
  const attrs = [...key, ...e.attrs.map((a) => ("spread" in a ? ` {...${expr(a.spread, 0)}}` : attr(a.name, a.value)))];
  if (e.selfClosing && e.children.length === 0) return `<${tag}${attrs.join("")} />`;
  const children = e.children.map((c) => {
    if (c.k === "text") {
      const text = jsxSafeText(c.lit, "child");
      if (text !== null) return text;
      return `{${expr(c.lit, 0)}}`;
    }
    return c.expr.k === "jsx" ? renderJsx(c.expr) : `{${expr(c.expr, 0)}}`;
  });
  return `<${tag}${attrs.join("")}>${children.join("")}</${tag}>`;
}

function pad(depth: number, opts: PrintOptions): string {
  return opts.indent.repeat(depth);
}

function printBody(body: readonly Stmt[], depth: number, out: string[], opts: PrintOptions): void {
  const params = bodyParams;
  bodyParams = [];
  const inSwitch = bodyInSwitch;
  bodyInSwitch = false;
  const demoted = arrowListDemotions(body, params, inSwitch);
  const saved = listDemotions;
  listDemotions = demoted;
  let safe = true;
  try {
    for (const s of body) {
      listDemotions = demoted;
      classCtorDeclSafe = safe;
      printStmt(s, depth, out, opts);
      if (!(s.k === "func" || s.k === "comment" || s.k === "directive" || s.k === "decl" || isNameOnlyVar(s) || isZeroCommaFnVar(s))) safe = false;
    }
  } finally {
    listDemotions = saved;
  }
}

/** fix-globalcls-1221 (findings row 16): fn-naming's name-only declaration
 *  `var _fnN = {key: function/class ...}.key` evaluates no user code (an
 *  object literal holding a closure, then an own data-property read), so a
 *  classCtor declaration after it still has nothing running before it. */
function isNameOnlyVar(s: Stmt): boolean {
  if (s.k !== "init" || s.kind !== "var") return false;
  const v = s.value;
  if (v.k !== "member" || v.prop.k !== "lit" || v.obj.k !== "object" || v.obj.props.length !== 1) return false;
  const p = v.obj.props[0]!;
  return !("k" in p) && !p.computed && p.key === v.prop.text && p.value.k === "func";
}

/** integrate-1218 (fixture 1500 after fix1090): `var _fnN = (0, function () {...})`,
 *  the form that keeps an anonymous closure's `.name` "", only creates a closure,
 *  so a classCtor declaration after it still has nothing running before it. */
function isZeroCommaFnVar(s: Stmt): boolean {
  if (s.k !== "init" || s.kind !== "var") return false;
  const v = s.value;
  return v.k === "seq" && v.exprs.length === 2 && v.exprs[0]!.k === "lit" && v.exprs[0]!.text === "0" && v.exprs[1]!.k === "func";
}

/** Fixture 1500: whether the statement being printed has only declarations
 *  ahead of it in its list, so nothing can run before it. An unraised class
 *  constructor declaration prints as `var N = class { ... };` there -- a class
 *  is not hoisted like the function declaration it replaces, so this is the
 *  only position where the two are indistinguishable. */
let classCtorDeclSafe = false;

/** A class constructor (`classCtor`) left a plain function by every rung,
 *  printed as the constructor-only class it is: non-writable `prototype`,
 *  and a call without `new` throws the class-constructor TypeError (fixture
 *  1500). A class body is strict code, so a leading `"use strict"` goes (a
 *  directive is a SyntaxError beside non-simple parameters). */
function ctorOnlyClass(name: string | null, params: readonly Param[], body: readonly Stmt[]): Extract<Expr, { k: "class" }> {
  const rest = body.filter((st, i) => !(st.k === "directive" && body.slice(0, i).every((b) => b.k === "directive" || b.k === "comment")));
  return { k: "class", name, superClass: null, members: [{ kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: { k: "func", name: null, params, body: rest } }] };
}

/** Parameter names of the function whose body `printBody` prints next (a
 *  statement-level arrow's `const` may not redeclare one). */
let bodyParams: readonly string[] = [];
/** The next `printBody` prints one case of a `switch`: the block is one
 *  lexical scope across its cases, so no statement-level arrow is safe. */
let bodyInSwitch = false;
/** Statement-level arrows of the list being printed that print as `function`. */
let listDemotions: ReadonlyMap<Stmt, string> = new Map();
/** The `func` value printed where NamedEvaluation names it `func.name`
 *  (`name = ...`, `let name = ...`, `{ name: ... }`). */
let namedValue: Expr | undefined;
/** `PrintOptions.onArrowDemoted` of the live `printProgram` call. */
let arrowSink: ((name: string | null, reason: string) => void) | undefined;

function paramNames(params: readonly Param[]): string[] {
  const out: string[] = [];
  for (const p of params) if (typeof (p as { name?: unknown }).name === "string") out.push((p as { name: string }).name);
  return out;
}

/** An arrow-marked `func` expression prints as an arrow (design
 *  arrows-as-arrows.md 3.4) unless its body names its own frame or itself. */
function exprArrowForm(e: Extract<Expr, { k: "func" }>): boolean {
  if (arrowDemotion(e) !== null) return false;
  return e.name === null || !arrowNamesItself(e);
}

function arrowNamesItself(e: Extract<Expr, { k: "func" }>): boolean {
  const self = e.name;
  if (self === null) return false;
  let hit = false;
  const visit = (n: unknown): void => {
    if (hit || n === null || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const x of n) visit(x);
      return;
    }
    const o = n as Record<string, unknown>;
    if (o["k"] === "ident" && o["name"] === self) {
      hit = true;
      return;
    }
    for (const k of Object.keys(o)) if (k !== "origin") visit(o[k]);
  };
  visit(e.body);
  visit(e.params);
  return hit;
}

const BARE_KEY = /^[A-Za-z_$][\w$]*$/;

/** Indent depth of the statement being printed; an inline function expression
 *  (`render()`'s `"func"` case) indents its body one level below and aligns
 *  its closing brace with it. */
let curDepth = 0;

function printStmt(s: Stmt, depth: number, out: string[], opts: PrintOptions): void {
  // A `classCtor` declaration's lines also depend on `classCtorDeclSafe`
  // (its position in the enclosing list), so it is never memoised.
  const memo = s.k === "func" && s.classCtor === true ? undefined : plainLineMemo;
  if (memo !== undefined) {
    const hit = memo.get(s);
    if (hit !== undefined && hit.depth === depth) {
      for (const l of hit.lines) out.push(l);
      return;
    }
  }
  if (memo !== undefined) plainLineMisses++;
  const start = out.length;
  const saved = curDepth;
  curDepth = depth;
  try {
    printStmtInner(s, depth, out, opts);
  } finally {
    curDepth = saved;
  }
  if (memo !== undefined) {
    workCounters.printStmtMisses++;
    memo.set(s, { depth, lines: out.slice(start) });
  }
}

function printStmtInner(s: Stmt, depth: number, out: string[], opts: PrintOptions): void {
  const p = pad(depth, opts);
  if (originMarks !== undefined) {
    // `out.length` is the index of the entry this statement is about to push
    // first, i.e. the entry its first character lands in.
    const o = originOf(s);
    if (o !== undefined) originMarks.push({ idx: out.length, origin: o });
  }
  switch (s.k) {
    case "expr":
      // F16: an object-pattern destructuring assignment in statement
      // position must be parenthesised — a bare leading `{` parses as a
      // block statement, not an object pattern.
      if (s.expr.k === "destructure" && s.expr.pattern.k === "pobj") {
        out.push(`${p}(${expr(s.expr, 0)});`);
        return;
      }
      // F24-1: a bare `class` expression in statement position would parse as
      // a class *declaration* (and a nameless one is a syntax error), so it is
      // parenthesised exactly as the object-pattern case above is.
      if (s.expr.k === "class") {
        out.push(`${p}(${render(s.expr)});`);
        return;
      }
      {
        // A statement whose text STARTS with `function`/`async function`/`{`
        // (a function expression as a callee or member object, e.g.
        // `(function _fn3() {...})(a, b)` once closure-inline, spec 32, put
        // it there) would parse as a declaration or a block, silently
        // dropping the call: parenthesise the whole expression.
        const inc = s.expr.k === "assign" ? incDecUpdate(s.expr.target, s.expr.value) : null;
        if (inc !== null) {
          out.push(inc.operand === inc.name ? `${p}${inc.op}${inc.name};` : `${p}${inc.name} = ${inc.operand}; ${inc.op}${inc.name};`);
          return;
        }
        const text = expr(s.expr, 0);
        out.push(/^(?:async\s+)?function\b|^\{/.test(text) ? `${p}(${text});` : `${p}${text};`);
      }
      return;
    case "decl":
      if (s.names.length === 0) return;
      out.push(`${p}${s.kind} ${s.names.join(", ")};`);
      return;
    case "init": {
      // incdec-1213: `let t = X; ++t;` (never for `const`, nor `let x = x`).
      const inc = s.kind === "const" ? null : incDecUpdate({ k: "ident", name: s.name }, s.value);
      if (inc !== null && inc.operand !== inc.name) {
        out.push(`${p}${s.kind} ${s.name} = ${inc.operand}; ${inc.op}${s.name};`);
        return;
      }
      if (s.value.k === "func" && s.value.name === s.name) namedValue = s.value;
      out.push(`${p}${s.kind} ${s.name} = ${anonClassGuard(s.value, expr(s.value, ASSIGNMENT))};`);
      return;
    }
      return;
    case "if": {
      out.push(`${p}if (${expr(s.test, 0)}) {`);
      printBody(s.then, depth + 1, out, opts);
      // spec 09 F11 (src/passes/if-chain C3): `elseIf` marks an `else` arm
      // that was a chain link. Print `} else if (…) {` only when that arm is
      // exactly one `if` (stage B folded the condition block away); anything
      // else falls back to `} else {`, exactly as LoopForm.init/.step fall
      // back to `while`.
      let cur: Stmt & { k: "if" } = s;
      for (;;) {
        const link: Stmt | undefined = cur.elseIf === true && cur.else.length === 1 ? cur.else[0] : undefined;
        if (link === undefined || link.k !== "if") break;
        out.push(`${p}} else if (${expr(link.test, 0)}) {`);
        printBody(link.then, depth + 1, out, opts);
        cur = link;
      }
      if (cur.else.length > 0) {
        out.push(`${p}} else {`);
        printBody(cur.else, depth + 1, out, opts);
      }
      out.push(`${p}}`);
      return;
    }
    case "while":
      out.push(`${p}${s.label === null ? "" : `${s.label}: `}while (${s.test === undefined ? "true" : expr(s.test, 0)}) {`);
      printBody(s.body, depth + 1, out, opts);
      out.push(`${p}}`);
      return;
    case "do-while":
      out.push(`${p}${s.label === null ? "" : `${s.label}: `}do {`);
      printBody(s.body, depth + 1, out, opts);
      out.push(`${p}} while (${expr(s.test, 0)});`);
      return;
    case "for":
      out.push(`${p}${s.label === null ? "" : `${s.label}: `}for (${s.init === null ? "" : expr(s.init, 0)}; ${expr(s.test, 0)}; ${s.update === null ? "" : expr(s.update, 0)}) {`);
      printBody(s.body, depth + 1, out, opts);
      out.push(`${p}}`);
      return;
    case "for-in":
    case "for-of": {
      const decl = s.decl === null ? expr(s.left, 0) : `${s.decl} ${expr(s.left, 0)}`;
      out.push(`${p}${s.label === null ? "" : `${s.label}: `}for (${decl} ${s.k === "for-in" ? "in" : "of"} ${expr(s.right, 0)}) {`);
      printBody(s.body, depth + 1, out, opts);
      out.push(`${p}}`);
      return;
    }
    case "labeled":
      out.push(`${p}${s.label}: {`);
      printBody(s.body, depth + 1, out, opts);
      out.push(`${p}}`);
      return;
    case "break":
      out.push(`${p}break${s.label === null ? "" : ` ${s.label}`};`);
      return;
    case "continue":
      out.push(`${p}continue${s.label === null ? "" : ` ${s.label}`};`);
      return;
    case "return":
      out.push(`${p}return${s.arg === null ? "" : ` ${expr(s.arg, 0)}`};`);
      return;
    case "throw":
      out.push(`${p}throw ${expr(s.arg, 0)};`);
      return;
    case "try":
      out.push(`${p}try {`);
      printBody(s.block, depth + 1, out, opts);
      // spec 30 section 3.2: a folded `try`/`finally` prints no `catch` at all
      // (its handler was the duplicated finalizer) and appends `finally { }`.
      if (s.hasCatch !== false) {
        out.push(s.param === null ? `${p}} catch {` : `${p}} catch (${s.param}) {`);
        printBody(s.handler, depth + 1, out, opts);
      }
      if (s.finalizer !== undefined) {
        out.push(`${p}} finally {`);
        printBody(s.finalizer, depth + 1, out, opts);
      }
      out.push(`${p}}`);
      return;
    case "switch":
      out.push(`${p}switch (${expr(s.disc, 0)}) {`);
      for (const c of s.cases) {
        out.push(`${p}${opts.indent}${c.test === null ? "default:" : `case ${expr(c.test, 0)}:`}`);
        bodyInSwitch = true;
        printBody(c.body, depth + 2, out, opts);
      }
      out.push(`${p}}`);
      return;
    case "func": {
      if (s.classCtor === true && classCtorDeclSafe && s.generator !== true && s.async !== true) {
        out.push(`${p}var ${s.name} = ${withMarksSuspended(() => renderClass(ctorOnlyClass(null, s.params, s.body)))};`);
        return;
      }
      const startIdx = out.length;
      const demotion = s.arrow === true ? (listDemotions.get(s) ?? (listDemotions.has(s) ? null : arrowDemotion(s))) : null;
      if (s.arrow === true && demotion !== null) arrowSink?.(s.name, demotion);
      // Design 3.3: a statement-level arrow is `const N = (p) => {...};` --
      // NamedEvaluation gives it `.name === N`, the declaration's own name.
      const asArrow = s.arrow === true && demotion === null;
      out.push(asArrow ? `${p}const ${s.name} = (${paramList(s.params)}) => {` : `${p}${s.async === true ? "async " : ""}function${s.generator === true ? "*" : ""} ${s.name}(${paramList(s.params)}) {`);
      bodyParams = paramNames(s.params);
      printBody(s.body, depth + 1, out, opts);
      out.push(asArrow ? `${p}};` : `${p}}`);
      if (funcMarks !== undefined) funcMarks.push({ name: s.name, startIdx, endIdxExclusive: out.length });
      return;
    }
    case "classdecl":
      // F24-1: declaration position -- no parentheses, no trailing semicolon.
      out.push(`${p}${s.value.k === "class" ? withMarksSuspended(() => renderClass({ ...s.value, k: "class", name: s.name } as Extract<Expr, { k: "class" }>)) : `class ${s.name} { }`}`);
      return;
    case "directive":
      out.push(`${p}"${s.text}";`);
      return;
    case "iife":
      out.push(`${p}(function () {`);
      printBody(s.body, depth + 1, out, opts);
      out.push(`${p}})();`);
      return;
    case "comment":
      for (const line of s.text.split("\n")) out.push(`${p}// ${line}`);
      return;
    case "raw":
      for (const line of s.text.split("\n")) out.push(line.length === 0 ? "" : `${p}${line}`);
      return;
  }
}

/**
 * incdec-1213 (docs/specs/05-emitter.md): `target = value` where `value` is
 * the `Inc`/`Dec` lowering's marked `typeof X === "bigint" ? X ± 1n : +X ± 1`
 * and both `target` and `X` are plain identifiers. Prefix `++`/`--` on a
 * binding is exactly ToNumeric then ±1 (Number or BigInt) stored back, so
 * `target = X; ++target` is that assignment, and it is the source form
 * hermesc compiles to the single opcode. Any other shape (a pass rewrote
 * an operand, a member target) keeps printing the expansion.
 */
function incDecUpdate(target: Expr, value: Expr): { readonly name: string; readonly operand: string; readonly op: "++" | "--" } | null {
  if (target.k !== "ident" || value.k !== "cond" || value.incdec === undefined) return null;
  const sign = value.incdec === "++" ? "+" : "-";
  const { test: t, then: a, else: b } = value;
  if (t.k !== "bin" || t.op !== "===" || t.left.k !== "unary" || t.left.op !== "typeof " || t.left.arg.k !== "ident" || t.right.k !== "lit" || t.right.text !== '"bigint"') return null;
  const x = t.left.arg.name;
  // land2-1213: a copy is two stores to the target. That is free for a
  // register, but an env slot would get two StoreToEnvironment and a global
  // two puts (a setter runs twice), so those keep the expansion.
  if (x !== target.name && (target.global === true || target.env === true)) return null;
  if (a.k !== "bin" || a.op !== sign || a.left.k !== "ident" || a.left.name !== x || a.right.k !== "lit" || a.right.text !== "1n") return null;
  if (b.k !== "bin" || b.op !== sign || b.left.k !== "unary" || b.left.op !== "+" || b.left.arg.k !== "ident" || b.left.arg.name !== x || b.right.k !== "lit" || b.right.text !== "1") return null;
  return { name: target.name, operand: x, op: value.incdec };
}

/** Renders `e`, parenthesised when its precedence is below `min`. */
/** hunt8-1214 (fixture 1081): a nameless `class` expression assigned to (or
 *  initialising) a plain identifier takes that identifier as its `.name` (JS
 *  NamedEvaluation), but the Hermes constructor's name is "" (class-recover
 *  leaves `name` null only for an empty or non-identifier name). `(0, class
 *  {...})` is not an anonymous function definition, so it keeps "". */
function anonClassGuard(value: Expr, printed: string): string {
  return value.k === "class" && value.name === null && value.nameAs === undefined ? `(0, ${printed})` : printed;
}

export function expr(e: Expr, min: number): string {
  const text = render(e);
  const wrapped = precedence(e) < min ? `(${text})` : text;
  return e.k === "member" && e.comment !== undefined ? `${wrapped} /* ${e.comment} */` : wrapped;
}

/** F24-1: run `f` with the line-map/function-mark collectors switched off.
 *  See the `class` case of `render` for why. */
function withMarksSuspended<T>(f: () => T): T {
  const savedOrigins = originMarks;
  const savedFuncs = funcMarks;
  originMarks = undefined;
  funcMarks = undefined;
  try {
    return f();
  } finally {
    originMarks = savedOrigins;
    funcMarks = savedFuncs;
  }
}

/** F24-1: `class N extends S { ... }`, members in array order (which is the
 *  install order the `class-recover` rung captured). */
function renderClass(e: Extract<Expr, { k: "class" }>): string {
  const head = `class${e.name !== null ? ` ${e.name}` : ""}${e.superClass !== null ? ` extends ${expr(e.superClass, MEMBER)}` : ""} {`;
  const lines: string[] = [];
  for (const m of e.members) lines.push(...classMemberLines(m));
  return lines.length === 0 ? `${head}}` : `${head}\n${lines.join("\n")}\n}`;
}

function classMemberKey(m: ClassMember): string {
  if (m.computed) return `[${expr(m.key, ASSIGNMENT)}]`;
  if (m.key.k === "ident") return m.key.name;
  // A member key arrives as the string literal the install used. Print it
  // bare when it is a valid identifier -- `speak() {}`, not `"speak"() {}` --
  // and as the string literal otherwise (which a class body also accepts).
  if (m.key.k === "lit") {
    const text = m.key.text;
    const bare = text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : null;
    if (bare !== null && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(bare)) return bare;
  }
  return render(m.key);
}

function classMemberLines(m: ClassMember): string[] {
  const key = `${m.static ? "static " : ""}${classMemberKey(m)}`;
  if (m.kind === "field") return [`  ${key}${m.value === null ? "" : ` = ${expr(m.value, ASSIGNMENT)}`};`];
  const fn = m.value;
  if (fn === null || fn.k !== "func") return [`  ${key} = ${fn === null ? "undefined" : expr(fn, ASSIGNMENT)};`];
  const prefix = `${fn.async === true ? "async " : ""}${m.kind === "get" ? "get " : m.kind === "set" ? "set " : ""}${fn.generator === true ? "*" : ""}`;
  const out: string[] = [`  ${prefix}${key}(${paramList(fn.params)}) {`];
  printBody(fn.body, 2, out, { indent: "  " });
  out.push("  }");
  return out;
}

function render(e: Expr): string {
  switch (e.k) {
    case "ident":
      return e.name;
    case "lit":
      return e.text;
    case "this":
      return "this";
    case "argumentsObject":
      return "arguments";
    case "regex":
      // F23-3/R-L5: an empty pattern is never printed as `//` (a comment
      // opener) — the writer computes `pattern` from `.source`, which is
      // `(?:)` for the empty case, so this can only fire on a malformed
      // hand-built node.
      if (e.pattern === "") throw new Error("regex literal: empty pattern would print as `//`");
      return `/${e.pattern}/${e.flags}`;
    case "member": {
      // A numeric-literal callee/object needs parentheses: `1 .x` is a syntax
      // trap, and `(1).x` is the standard workaround.
      const objText = expr(e.obj, MEMBER);
      const obj = e.obj.k === "lit" && /^-?\d/.test(e.obj.text) ? `(${e.obj.text})` : objText;
      return e.computed ? `${obj}[${expr(e.prop, 0)}]` : `${obj}.${(e.prop as { text: string }).text}`;
    }
    case "optmember": {
      // F18: same numeric-literal-object trap as `member`.
      const objText = expr(e.obj, MEMBER);
      const obj = e.obj.k === "lit" && /^-?\d/.test(e.obj.text) ? `(${e.obj.text})` : objText;
      return e.computed ? `${obj}?.[${expr(e.prop, 0)}]` : `${obj}?.${(e.prop as { text: string }).text}`;
    }
    case "call":
      return `${expr(e.callee, MEMBER)}(${e.args.map((a) => expr(a, ASSIGNMENT)).join(", ")})`;
    case "optcall": // F18
      return `${expr(e.callee, MEMBER)}?.(${e.args.map((a) => expr(a, ASSIGNMENT)).join(", ")})`;
    case "new":
      return `new ${expr(e.callee, MEMBER + 1)}(${e.args.map((a) => expr(a, ASSIGNMENT)).join(", ")})`;
    case "bin":
    case "logical": {
      const prec = BINARY_PRECEDENCE[e.op] ?? 1;
      const spaced = /^[a-z]/.test(e.op);
      const left = expr(e.left, prec);
      // Right operand needs prec+1 for left-associative operators.
      const right = expr(e.right, e.op === "**" ? prec : prec + 1);
      return spaced ? `${left} ${e.op} ${right}` : `${left} ${e.op} ${right}`;
    }
    case "unary": {
      const inner = expr(e.arg, UNARY);
      // `- -x` and `+ +x` must not run together into `--`/`++`.
      const sep = (e.op === "-" && inner.startsWith("-")) || (e.op === "+" && inner.startsWith("+")) ? " " : "";
      return `${e.op}${sep}${inner}`;
    }
    case "assign": {
      if (e.define === true && e.target.k === "member") {
        // An own data define (ast.ts `define`): never a [[Set]].
        const t = e.target;
        const key = t.computed ? expr(t.prop, ASSIGNMENT) : JSON.stringify(t.prop.k === "lit" ? t.prop.text : expr(t.prop, PRIMARY));
        return `__hbc_defineOwn(${expr(t.obj, ASSIGNMENT)}, ${key}, ${expr(e.value, ASSIGNMENT)})`;
      }
      const inc = incDecUpdate(e.target, e.value);
      if (inc !== null) return inc.operand === inc.name ? `${inc.op}${inc.name}` : `(${inc.name} = ${inc.operand}, ${inc.op}${inc.name})`;
      if (e.target.k === "ident" && e.value.k === "func" && e.value.name === e.target.name) namedValue = e.value;
      return `${expr(e.target, MEMBER)} = ${e.target.k === "ident" ? anonClassGuard(e.value, expr(e.value, ASSIGNMENT)) : expr(e.value, ASSIGNMENT)}`;
    }
    case "yield": // F25-1
      return e.arg === null ? (e.delegate ? "yield*" : "yield") : `yield${e.delegate ? "*" : ""} ${expr(e.arg, ASSIGNMENT)}`;
    case "await": // F25-1
      return `await ${expr(e.arg, UNARY)}`;
    case "destructure": // F16
      return `${renderPattern(e.pattern)} = ${expr(e.source, ASSIGNMENT)}`;
    case "cond":
      return `${expr(e.test, CONDITIONAL + 1)} ? ${expr(e.then, ASSIGNMENT)} : ${expr(e.else, ASSIGNMENT)}`;
    case "array":
      return `[${e.elements.map((x) => expr(x, ASSIGNMENT)).join(", ")}]`;
    case "object":
      return `{${e.props.map((p) => ("k" in p ? `...${expr(p.arg, ASSIGNMENT)}` : `${p.computed ? `[${p.keyExpr !== undefined ? expr(p.keyExpr, ASSIGNMENT) : p.key}]` : p.key}: ${(!p.computed && p.value.k === "func" && p.value.name !== null && (p.key === p.value.name || p.key === JSON.stringify(p.value.name)) ? (namedValue = p.value) : undefined, expr(p.value, ASSIGNMENT))}`)).join(", ")}}`;
    case "spread": // F17
      return `...${expr(e.arg, ASSIGNMENT)}`;
    case "seq":
      return e.exprs.map((x) => expr(x, ASSIGNMENT)).join(", ");
    case "template": {
      // F14: quasis are raw source text, printed verbatim — the node's
      // builder owns escaping (docs/specs/passes/14-template-literal.md §3).
      let out = "`";
      for (let i = 0; i < e.quasis.length; i++) {
        out += e.quasis[i];
        if (i < e.exprs.length) out += "${" + expr(e.exprs[i]!, 0) + "}";
      }
      return out + "`";
    }
    case "tagged":
      return `${expr(e.tag, MEMBER)}${render(e.quasi)}`;
    case "jsx":
      // D20: JSX only under `--jsx`; otherwise the exact call it stands for.
      return jsxOutput ? renderJsx(e) : render(jsxToCall(e));
    case "class":
      // F24-1. The body prints with the same convention the `func` expression
      // above uses: its own two-space indentation, spliced into whatever entry
      // the enclosing statement is building. The line-map marks are suspended
      // across it -- a member body is not a physical line of the enclosing
      // `out` array, so a mark taken inside it could not name one (spec 05
      // section 16's "partial by design").
      // Fixture 1975: a non-identifier NamedEvaluation name is kept by the
      // property key of fn-naming's name-only form (`{"a-b": class {}}["a-b"]`).
      if (e.name === null && e.nameAs !== undefined) return `{${quote(e.nameAs)}: ${withMarksSuspended(() => renderClass(e))}}[${quote(e.nameAs)}]`;
      return withMarksSuspended(() => renderClass(e));
    case "func": {
      if (e.classCtor === true && e.generator !== true && e.async !== true) return withMarksSuspended(() => renderClass(ctorOnlyClass(e.name, e.params, e.body)));
      const out: string[] = [];
      const d = curDepth;
      const closer = `\n${"  ".repeat(d)}}`;
      const named = namedValue === e;
      namedValue = undefined;
      const asArrow = e.arrow === true && exprArrowForm(e);
      if (e.arrow === true && !asArrow) arrowSink?.(e.name, arrowDemotion(e) ?? "own-name");
      // Design 3.4: `.name` of a bare arrow is "" or its NamedEvaluation
      // context. A source name (not an emitter `_fnN`) outside such a
      // context keeps it through fn-naming's keyed form `{ N: () => {} }.N`.
      const keyed = asArrow && !named && e.name !== null && e.name !== "" && !FN_PLACEHOLDER.test(e.name) && e.name !== "__proto__";
      const keyText = keyed ? (BARE_KEY.test(e.name!) ? e.name! : JSON.stringify(e.name)) : "";
      const pre = keyed ? `{${keyText}: ` : "";
      const post = keyed ? `}${BARE_KEY.test(e.name!) ? `.${keyText}` : `[${keyText}]`}` : "";
      if (asArrow && !keyed && e.body.length === 1 && e.body[0]!.k === "return" && e.body[0]!.arg !== null && inlineRecords === undefined) {
        const r = expr(e.body[0]!.arg, ASSIGNMENT);
        return `(${paramList(e.params)}) => ${r.startsWith("{") ? `(${r})` : r}`;
      }
      const header = asArrow ? `${pre}(${paramList(e.params)}) => {` : `${e.async === true ? "async " : ""}function${e.generator === true ? "*" : ""} ${e.name ?? ""}(${paramList(e.params)}) {`;
      // §16.2: this body prints into a SEPARATE array whose text is then
      // spliced into the middle of an enclosing `out` entry, so a mark taken
      // here cannot name a physical line. With no hook live there is nothing
      // to collect and nothing to insert — the hookless path below is exactly
      // the code that shipped before the sentinel existed.
      // `bodyParams` is set only now: building `header` printed the params,
      // and a function in a default would have consumed it.
      const myParams = paramNames(e.params);
      if (inlineRecords === undefined) {
        bodyParams = myParams;
        printBody(e.body, d + 1, out, { indent: "  " });
        return `${header}\n${out.join("\n")}${closer}${post}`;
      }
      // With a hook live: collect this body's marks against its OWN array,
      // convert them to lines relative to this function's own text (line 1 is
      // `header`, so `out[0]` starts on line 2) and hand them to
      // `printProgram`'s post-pass through a sentinel it can locate.
      const savedOrigins = originMarks;
      const savedFuncs = funcMarks;
      const mine: typeof originMarks = savedOrigins !== undefined ? [] : undefined;
      const mineFuncs: typeof funcMarks = savedFuncs !== undefined ? [] : undefined;
      originMarks = mine;
      funcMarks = mineFuncs;
      try {
        bodyParams = myParams;
        printBody(e.body, d + 1, out, { indent: "  " });
      } finally {
        originMarks = savedOrigins;
        funcMarks = savedFuncs;
      }
      const relStart: number[] = new Array(out.length + 1);
      relStart[0] = 2;
      for (let i = 0; i < out.length; i++) relStart[i + 1] = relStart[i]! + 1 + countNewlines(out[i]!);
      const marks = (mine ?? []).filter((m) => m.idx < out.length).map((m) => ({ relLine: relStart[m.idx]!, origin: m.origin }));
      const ranges = (mineFuncs ?? []).map((m) => ({ name: m.name, relStart: relStart[m.startIdx]!, relEnd: relStart[m.endIdxExclusive - 1]! }));
      // …and this function's own range, when `emitModule` gave it the `_fnN`
      // name `ranges.jsonl` keys on. An anonymous one gets no row: a range
      // that names nothing is not a fact anybody can use.
      if (typeof e.name === "string" && e.name.length > 0) ranges.push({ name: e.name, relStart: 1, relEnd: relStart[out.length]! });
      const id = inlineRecords.length;
      inlineRecords.push({ marks, ranges });
      return `${pre}${SENTINEL_OPEN}${id.toString(36)}${SENTINEL_CLOSE}${header.slice(pre.length)}\n${out.join("\n")}${closer}${post}`;
    }
  }
}
