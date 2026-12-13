// W_PASS_REFUSED reasons for the for-in matcher (spec 21 §4.1, forinwarn-1213).
import { test } from "node:test";
import assert from "node:assert/strict";
import { match } from "../../../src/passes/for-in/match.ts";
import { structure } from "../../../src/structure/index.ts";
import { seq } from "../../../src/structure/ir.ts";
import type { LabelId, Stmt } from "../../../src/structure/ir.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { addr, imm, insn, reg, synthCfg } from "./synth.ts";

function forInSynth(opts: { exhaustedBreaksTo?: LabelId; scratchTouched?: boolean; testsOtherRegister?: boolean; noSetupGpl?: boolean; prefix?: string } = {}) {
  const bodyInsns = opts.scratchTouched === true
    ? [insn("Mov", reg(8), reg(1)), insn("LoadConstUInt8", reg(4), imm(7))] // writes the enumerator's index scratch
    : [insn("Mov", reg(8), reg(1))];
  const cfg = synthCfg([
    { succs: [3, 1], insns: [insn("Mov", reg(5), reg(9)), insn(opts.noSetupGpl === true ? "Mov" : "GetPNameList", reg(6), reg(5), reg(4), reg(3)), insn("JmpUndefined", addr(12), reg(6))] },
    { succs: [3, 2], insns: [...(opts.prefix === undefined ? [] : [insn(opts.prefix, reg(8), reg(1))]), insn("GetNextPName", reg(1), reg(6), reg(5), reg(4), reg(3)), insn("JmpUndefined", addr(8), reg(opts.testsOtherRegister === true ? 8 : 1))] },
    { succs: [1], insns: bodyInsns },
    { succs: [], insns: [insn("Ret", reg(2))] },
  ]);
  const loop: Stmt = {
    k: "loop",
    label: 1,
    body: seq([
      { k: "block", cfgBlock: 1 },
      { k: "if", cfgBlock: 1, then: { k: "break", label: opts.exhaustedBreaksTo ?? 0 }, else: seq([]) },
      { k: "block", cfgBlock: 2 },
      { k: "continue", label: 1 },
    ]),
  };
  const outerBody = seq([
    { k: "block", cfgBlock: 0 },
    { k: "if", cfgBlock: 0, then: { k: "break", label: 0 }, else: seq([]) },
    loop,
  ]);
  const root: Stmt = { k: "labeled", label: 0, body: outerBody };
  const fn = structure(cfg);
  const ctx: PassContext = {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg,
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    applied: ["loop-cond", "for-header"],
    diagnostic: () => {},
    structured: { ...fn, root },
    parentOf: (node: unknown) => (node === loop ? { parent: outerBody, index: 2 } : null),
  };
  return { cfg, root, loop, ctx };
}


function reasons(opts: Parameters<typeof forInSynth>[0]): string[] {
  const s = forInSynth(opts);
  const got: string[] = [];
  const ctx = { ...s.ctx, refuse: (_n: unknown, r: string) => got.push(r) };
  const m = match(s.loop, ctx);
  if (got.length === 0) assert.notEqual(m, null, "no refusal means a match");
  else assert.equal(m, null);
  return got;
}

test("for-in refusal reasons: control matches and reports nothing", () => {
  assert.deepEqual(reasons({}), []);
});
test("for-in refusal reasons: P3 guard register", () => {
  assert.deepEqual(reasons({ testsOtherRegister: true }), ["P3-guard-register"]);
});
test("for-in refusal reasons: P5 exit label mismatch", () => {
  assert.deepEqual(reasons({ exhaustedBreaksTo: 1 }), ["P5-exit-label-mismatch"]);
});
test("for-in refusal reasons: P6 shared enumerator state", () => {
  assert.deepEqual(reasons({ scratchTouched: true }), ["P6-enumerator-state-shared"]);
});
test("for-in refusal reasons: P4 setup is not GetPNameList", () => {
  assert.deepEqual(reasons({ noSetupGpl: true }), ["P4-no-setup"]);
});
test("for-in refusal reasons: P3 non-Mov header prefix", () => {
  assert.deepEqual(reasons({ prefix: "Add" }), ["P3-header-prefix"]);
});
