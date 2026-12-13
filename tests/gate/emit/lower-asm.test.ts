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
import { lowerAsm, lowerInstructions, NotFakedError } from "../../support/lower-asm.ts";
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

/** Every env-graph answer the fake defaults is made to throw here, so an
 *  instruction whose production lowering depends on the env graph is skipped
 *  rather than compared against a default production would not give. */
const unfaked = (m: string) => (): never => {
  throw new NotFakedError(m);
};
const ENV_UNFAKED: Partial<LoweringContext> = {
  envViewOp: unfaked("envViewOp"),
  envViewRead: unfaked("envViewRead"),
  closureEnvView: unfaked("closureEnvView"),
  closureFactory: unfaked("closureFactory"),
  closureName: unfaked("closureName"),
  loopLocalSlotsAt: unfaked("loopLocalSlotsAt"),
  inlineClosure: unfaked("inlineClosure"),
};

test("lowerAsm sentinel: the fake context lowers every construct fixture's v99 entry block exactly as production does", (t) => {
  const dirs = readdirSync(CONSTRUCTS).filter((d) => existsSync(join(CONSTRUCTS, d, "v99.hbc"))).sort();
  if (dirs.length === 0) {
    t.skip("construct fixtures not built (INCONCLUSIVE, not a failure)");
    return;
  }
  let compared = 0;
  const mismatches: string[] = [];
  for (const d of dirs) {
    const { module, analysis } = prepareModule(new Uint8Array(readFileSync(join(CONSTRUCTS, d, "v99.hbc"))), { resolveV98Ambiguity: true });
    const cfg = analysis.cfg(0);
    const fn = analysis.decoded(0);
    const block = cfg.blocks[cfg.entry]!;
    // Production: the statements function 0's emitted body carries, grouped
    // by the instruction that produced them (spec 05 §16 origins).
    let body: Stmt | undefined;
    emitModule(analysis, { provenanceComments: false, strictEnv: true, astPasses: (s, c) => { if (c.functionIndex === 0) body = s; return { fn: s, diagnostics: [] }; } });
    const prod = new Map<number, Stmt[]>();
    const walk = (n: unknown): void => {
      if (n === null || typeof n !== "object") return;
      if (Array.isArray(n)) { for (const x of n) walk(x); return; }
      const o = typeof (n as { k?: unknown }).k === "string" ? originOf(n as Stmt) : undefined;
      if (o !== undefined && o.fn === 0) prod.set(o.start, [...(prod.get(o.start) ?? []), n as Stmt]);
      for (const v of Object.values(n)) walk(v);
    };
    walk(body);
    const r = lowerInstructions({ block: block.instructions, basicBlock: block, functionInstructions: fn.instructions, table: module.layout.opcodeTable!, version: module.header.version, strict: fn.header.flags.strictMode, frameSize: fn.header.frameSize, mod: module, ctx: { cfg, ...ENV_UNFAKED }, skipUnfaked: true });
    const strip = (s: Stmt): Stmt => { const { origin: _o, ...rest } = s as Stmt & { origin?: unknown }; return rest as Stmt; };
    for (const [i, insn] of block.instructions.entries()) {
      const mine = r.perInsn[i];
      if (insn.kind !== "normal" || mine === null || mine === undefined) continue;
      compared++;
      const a = printProgram(mine).trim();
      const b = printProgram((prod.get(insn.offset) ?? []).map(strip)).trim();
      if (a !== b) mismatches.push(`${d} @${insn.offset} ${insn.name}: lowerAsm ${JSON.stringify(a)} vs production ${JSON.stringify(b)}`);
    }
  }
  assert.deepEqual(mismatches, []);
  assert.ok(compared > 5000, `premise: the sentinel compared ${compared} instructions`);
});
