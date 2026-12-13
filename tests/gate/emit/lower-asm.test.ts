// LS2 (docs/specs/05-emitter.md §4, "The lowering seam"): the `lowerAsm` test
// harness (tests/support/lower-asm.ts) and the sentinel that keeps its fake
// `LoweringContext` equal to production lowering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareModule } from "../../../src/decompile.ts";
import type { Stmt } from "../../../src/emit/ast.ts";
import { emitModule } from "../../../src/emit/index.ts";
import type { LoweringContext } from "../../../src/emit/lower.ts";
import { originOf } from "../../../src/emit/origin.ts";
import { printProgram } from "../../../src/emit/print.ts";
import { lowerAsm, lowerInstructions } from "../../support/lower-asm.ts";
import { repoRoot } from "../../support/paths.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");

// --- the 3-line shape ------------------------------------------------------

test("lowerAsm: LoadConstString interns its s: operand", () => {
  assert.equal(lowerAsm({ asm: ['LoadConstString r0, s:"hi"'] }).js, 'r0 = "hi";');
});

test("lowerAsm (8bf15a14): DefineOwnByVal on a fresh object with a static numeric key is a plain store", () => {
  const r = lowerAsm({ asm: ["NewObject r0", "LoadConstUInt8 r2, 3", "DefineOwnByVal r0, r1, r2, 1"] });
  assert.equal(r.line(2), "r0[r2] = r1;");
});

test("lowerAsm (8bf15a14): a dynamic key, and a static \"__proto__\" key, define rather than set", () => {
  assert.match(lowerAsm({ asm: ["NewObject r0", "DefineOwnByVal r0, r1, r2, 1"] }).line(1), /^Object\.defineProperty\(r0, r2, \{value: r1, writable: true/);
  assert.match(lowerAsm({ asm: ["NewObject r0", 'LoadConstString r2, s:"__proto__"', "DefineOwnByVal r0, r1, r2, 1"] }).line(2), /^Object\.defineProperty/);
});

test("lowerAsm: the v96 PutOwnByVal spelling lowers the same (version option)", () => {
  assert.equal(lowerAsm({ version: 96, asm: ["NewObject r0", "LoadConstUInt8 r2, 3", "PutOwnByVal r0, r1, r2, 1"] }).line(2), "r0[r2] = r1;");
});

test("lowerAsm: the new triple fuses through the real planBlock (§7.5), v96 and v99", () => {
  assert.equal(lowerAsm({ version: 96, asm: ["CreateThis r2, r1, r0", "Construct r3, r0, 1", "SelectObject r4, r2, r3"] }).js, "r3 = new r0();\nr4 = r3;");
  assert.equal(lowerAsm({ asm: ["CreateThisForNew r2, r0, 0", "Construct r3, r0, 1", "SelectObject r4, r2, r3"] }).js, "r3 = new r0();\nr4 = r3;");
});

test("lowerAsm (13e92cf0, post-merge pin): an accessor half the block never writes is a literal undefined and is left out", () => {
  // In lowerAsm the block is the whole function with no predecessors, so a
  // register nothing writes still holds its initial `undefined`
  // (noDefinedWriterReaches): only the written half reaches the descriptor.
  assert.equal(lowerAsm({ asm: ["NewObject r0", "Mov r2, r5", "DefineOwnGetterSetterByVal r0, r1, r2, r3, 1"] }).line(2), "Object.defineProperty(r0, r1, {get: r2, enumerable: true, configurable: true});");
  // Neither half written: both are left out.
  assert.equal(lowerAsm({ asm: ["NewObject r0", "DefineOwnGetterSetterByVal r0, r1, r2, r3, 1"] }).line(1), "Object.defineProperty(r0, r1, {enumerable: true, configurable: true});");
  // Both halves really written: both stay.
  assert.equal(lowerAsm({ asm: ["NewObject r0", "Mov r2, r5", "Mov r3, r4", "DefineOwnGetterSetterByVal r0, r1, r2, r3, 1"] }).line(3), "Object.defineProperty(r0, r1, {get: r2, set: r3, enumerable: true, configurable: true});");
});

// --- error modes -----------------------------------------------------------

test("lowerAsm: an unknown mnemonic or a wrong operand count throws before lowering", () => {
  assert.throws(() => lowerAsm({ asm: ["Bogus r0"] }), /lowerAsm: Bogus r0: unknown mnemonic Bogus in hbc99-mar2026/);
  assert.throws(() => lowerAsm({ asm: ["CreateThisForNew r2, r1, r0, 0"] }), /takes 3 operands in hbc99-mar2026, got 4/);
});

test("lowerAsm (critique 3.1): a terminator is rejected with the decoder's own kind, not lowered", () => {
  assert.throws(() => lowerAsm({ asm: ["Jmp 3"] }), /lowerAsm: Jmp 3: Jmp is a jump instruction; terminators are not lowered here/);
  assert.throws(() => lowerAsm({ asm: ["Ret r0"] }), /Ret is a return instruction/);
  assert.throws(() => lowerAsm({ asm: ["Catch r0"] }), /Catch is a catch instruction/);
});

test("lowerAsm: an env read with no resolveEnv answer names the missing member", () => {
  assert.throws(() => lowerAsm({ asm: ["LoadFromEnvironment r0, r1, 0"] }), /lowerAsm: resolveEnv not faked \(pass ctx\.resolveEnv\)/);
});

// --- sentinel: the fake against production ---------------------------------

/** The members whose answer is production naming or the env graph, with no
 *  neutral fake value: the sentinel takes them from production's own
 *  `LoweringContext` (emitModule's `onLoweringContext` test seam). Every
 *  other member (fn, cfg, tables, argBase, argumentsReified, newTargetExpr,
 *  and thisExpr/argsExpr outside opcode generator bodies) is the fake's own
 *  rule, so this compares the fake's rules and real per-block planning. */
const FROM_PRODUCTION = ["resolveEnv", "envViewOp", "envViewRead", "closureEnvView", "closureFactory", "closureName", "loopLocalSlotsAt", "inlineClosure", "shapeKeyFor", "suspendStateFor", "paramExpr", "paramSlotStores"] as const;

/** Lower every block of every function of every v99 construct fixture through
 *  the fake and through production; returns mismatches, the count compared
 *  and the opcode coverage. */
function runSentinel(dirs: readonly string[]): { mismatches: string[]; compared: number; seen: Set<string>; reached: Set<string>; multiFns: number; fakeOnly: number; nulls: number } {
  let compared = 0, multiFns = 0, fakeOnly = 0, nulls = 0;
  const mismatches: string[] = [];
  const seen = new Set<string>();
  const reached = new Set<string>();
  const strip = (s: Stmt): Stmt => { const { origin: _o, ...rest } = s as Stmt & { origin?: unknown }; return rest as Stmt; };
  for (const d of dirs) {
    const { module, analysis } = prepareModule(new Uint8Array(readFileSync(join(CONSTRUCTS, d, "v99.hbc"))), { resolveV98Ambiguity: true });
    // Production: every function's emitted body, its statements grouped by
    // the instruction that produced them (spec 05 §16 origins).
    const ctxs = new Map<number, LoweringContext[]>();
    const prod = new Map<string, Stmt[]>();
    const walk = (n: unknown): void => {
      if (n === null || typeof n !== "object") return;
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      const o = typeof (n as { k?: unknown }).k === "string" ? originOf(n as Stmt) : undefined;
      if (o !== undefined) { const key = `${o.fn}@${o.start}`; prod.set(key, [...(prod.get(key) ?? []), n as Stmt]); }
      for (const v of Object.values(n)) walk(v);
    };
    let program: Stmt | undefined;
    emitModule(analysis, {
      provenanceComments: false,
      strictEnv: true,
      onLoweringContext: (fi, f) => { ctxs.set(fi, [...(ctxs.get(fi) ?? []), f]); },
      astPasses: (s, c) => { if (c.functionIndex === 0) program = s; return { fn: s, diagnostics: [] }; },
    });
    walk(program);
    for (let fi = 0; fi < module.header.functionCount; fi++) {
      const pc = ctxs.get(fi);
      // not emitted, or emitted twice (an inlined/remapped copy): no single production answer
      if (pc === undefined) continue;
      if (pc.length !== 1) { multiFns++; continue; }
      const p = pc[0]!;
      const cfg = analysis.cfg(fi);
      const fn = analysis.decoded(fi);
      const gen = p.thisExpr.k !== "this";
      const ctx: Partial<LoweringContext> = { cfg, ...Object.fromEntries(FROM_PRODUCTION.map((k) => [k, p[k]])), ...(gen ? { thisExpr: p.thisExpr, argsExpr: p.argsExpr } : {}) };
      for (const block of cfg.blocks) {
        for (const insn of block.instructions) if (insn.kind === "normal") seen.add(insn.name);
        let r;
        try {
          r = lowerInstructions({ block: block.instructions, basicBlock: block, functionInstructions: fn.instructions, fnIndex: fi, table: module.layout.opcodeTable!, version: module.header.version, strict: fn.header.flags.strictMode, frameSize: fn.header.frameSize, mod: module, ctx, skipUnfaked: true });
        } catch (e) {
          mismatches.push(`${d} fn${fi} block ${block.id}: lowerAsm threw ${(e as Error).message}`);
          continue;
        }
        for (const [i, insn] of block.instructions.entries()) {
          const mine = r.perInsn[i];
          if (insn.kind !== "normal") continue;
          if (mine === null) { nulls++; continue; }
          if (mine === undefined) continue;
          const theirs = prod.get(`${fi}@${insn.offset}`);
          // the instruction left no statement in the final tree (unreachable,
          // or folded by structuring into a condition): nothing to compare
          if (theirs === undefined) {
            // not a mismatch: the AST passes (temp inlining, dead-store removal)
            // fold a statement into its consumer or drop it, so no statement with
            // this origin survives to compare. Pinned by a ceiling below.
            if (mine.length > 0) fakeOnly++;
            continue;
          }
          compared++;
          reached.add(insn.name);
          const a = printProgram(mine).trim();
          const b = printProgram(theirs.map(strip)).trim();
          // structuring may duplicate a block (irreducible regions, try
          // retries, generator dispatch): n identical copies are a match
          const n = theirs.length / Math.max(1, mine.length);
          if (a !== b && !(Number.isInteger(n) && n > 1 && b === Array<string>(n).fill(a).join("\n"))) mismatches.push(`${d} fn${fi} @${insn.offset} ${insn.name}: lowerAsm ${JSON.stringify(a)} vs production ${JSON.stringify(b)}`);
        }
      }
    }
  }
  return { mismatches, compared, seen, reached, multiFns, fakeOnly, nulls };
}

test("lowerAsm sentinel: the fake context lowers every block of every function of every v99 construct fixture exactly as production does", (t) => {
  const dirs = readdirSync(CONSTRUCTS).filter((d) => existsSync(join(CONSTRUCTS, d, "v99.hbc"))).sort();
  if (dirs.length === 0) {
    t.skip("construct fixtures not built (INCONCLUSIVE, not a failure)");
    return;
  }
  const { mismatches, compared, seen, reached, multiFns, fakeOnly, nulls } = runSentinel(dirs);
  if (process.env.LOWERASM_SENTINEL_STATS === "1") {
    console.error(`sentinel: ${mismatches.length} mismatches; compared ${compared} instructions; skipped ${multiFns} functions emitted more than once; ${fakeOnly} fake-only instructions; ${nulls} unfaked (null); reached ${reached.size} of ${seen.size} non-terminator opcodes; never reached: ${[...seen].filter((n) => !reached.has(n)).sort().join(" ")}`);
  }
  assert.equal(nulls, 0, "no instruction may hit an unfaked member in the sentinel (those members come from production)");
  assert.ok(fakeOnly <= 60, `fake-only instructions (folded or dropped by the passes) ${fakeOnly} exceed the pinned ceiling 60 (was 43)`);
  assert.deepEqual(mismatches.slice(0, 40), []);
  assert.ok(compared > 40000, `premise: the sentinel compared ${compared} instructions`);
  assert.ok(reached.size >= 110, `premise: the sentinel reached ${reached.size} opcodes`);
});
