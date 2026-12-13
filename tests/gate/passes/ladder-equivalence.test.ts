// ONE-OFF (explicit-ladder L1, deleted in L2): the REGISTRY derived from
// src/passes/ladder.ts equals the pre-change hand-written REGISTRY field by
// field, and every ladder `gate` admits exactly what the old `versions`
// closure did, for hbc 80..100 x every layout class. Old list pasted from
// registry.ts at 6e984f4f.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REGISTRY } from "../../../src/passes/registry.ts";
import { gateAllows } from "../../../src/passes/ladder.ts";
import { LayoutClass } from "../../../src/parse/types.ts";
import type { Pass } from "../../../src/passes/types.ts";
import { argumentsForm } from "../../../src/passes/arguments-form/index.ts";
import { arrayLiteral } from "../../../src/passes/array-literal/index.ts";
import { valueJoin } from "../../../src/passes/value-join/index.ts";
import { asyncRecovery } from "../../../src/passes/async-recovery/index.ts";
import { switchChain } from "../../../src/passes/switch-chain/index.ts";
import { babelAsync } from "../../../src/passes/babel-async/index.ts";
import { literalForms } from "../../../src/passes/literal-forms/index.ts";
import { callShape } from "../../../src/passes/call-shape/index.ts";
import { classRecover } from "../../../src/passes/class-recover/index.ts";
import { ctorThis } from "../../../src/passes/ctor-this/index.ts";
import { superCall } from "../../../src/passes/super-call/index.ts";
import { defaultParams } from "../../../src/passes/default-params/index.ts";
import { destructure } from "../../../src/passes/destructure/index.ts";
import { spreadRest, spreadRestClass } from "../../../src/passes/spread-rest/index.ts";
import { optionalChain } from "../../../src/passes/optional-chain/index.ts";
import { objectLiteral } from "../../../src/passes/object-literal/index.ts";
import { objectLiteralArg } from "../../../src/passes/object-literal-arg/index.ts";
import { methodRead } from "../../../src/passes/method-read/index.ts";
import { privateFields } from "../../../src/passes/private-fields/index.ts";
import { inlineNew } from "../../../src/passes/inline-new/index.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import { fnNaming } from "../../../src/passes/fn-naming/index.ts";
import { forHeader } from "../../../src/passes/for-header/index.ts";
import { forIn } from "../../../src/passes/for-in/index.ts";
import { forOf } from "../../../src/passes/for-of/index.ts";
import { globalAccess } from "../../../src/passes/global-access/index.ts";
import { globalthisDeadStore } from "../../../src/passes/globalthis-dead-store/index.ts";
import { hermesInternalDeadStore } from "../../../src/passes/hermes-internal-dead-store/index.ts";
import { closureInline } from "../../../src/passes/closure-inline/index.ts";
import { ifChain } from "../../../src/passes/if-chain/index.ts";
import { labelClean } from "../../../src/passes/label-clean/index.ts";
import { labelCleanLate } from "../../../src/passes/label-clean-late/index.ts";
import { loopCond } from "../../../src/passes/loop-cond/index.ts";
import { regSplit } from "../../../src/passes/reg-split/index.ts";
import { switchRaise } from "../../../src/passes/switch-raise/index.ts";
import { jsxRecover } from "../../../src/passes/jsx-recover/index.ts";
import { templateLiteral } from "../../../src/passes/template-literal/index.ts";
import { tryClean } from "../../../src/passes/try-clean/index.ts";
import { finallyDedup } from "../../../src/passes/finally-dedup/index.ts";
import { fcallDiamond } from "../../../src/passes/fcall-diamond/index.ts";
import { tryShape } from "../../../src/passes/try-shape/index.ts";
import { tryTail } from "../../../src/passes/try-tail/index.ts";
import { varNaming } from "../../../src/passes/var-naming/index.ts";
import { closureNaming } from "../../../src/passes/closure-naming/index.ts";
import { webDeadStore } from "../../../src/passes/web-dead-store/index.ts";
import { yieldLoop } from "../../../src/passes/yield-loop/index.ts";
import { yieldRecovery } from "../../../src/passes/yield-recovery/index.ts";

const oldCallShapeLate: Pass = {
  ...(callShape as Pass),
  name: "call-shape-late",
  rerunOf: "call-shape",
  targets: ["660-call-shape-late"],
  after: ["call-shape", "reg-split"],
  before: ["web-dead-store", "var-naming"],
};

const OLD_REGISTRY: readonly Pass[] = [
  finallyDedup as Pass,
  fcallDiamond as Pass,
  loopCond as Pass,
  forHeader as Pass,
  forIn as Pass,
  forOf as Pass,
  switchRaise as Pass,
  ifChain as Pass,
  tryTail as Pass,
  tryShape as Pass,
  labelClean as Pass,
  exprRebuild as Pass,
  globalAccess as Pass,
  globalthisDeadStore as Pass,
  callShape as Pass,
  defaultParams as Pass,
  destructure as Pass,
  spreadRest as Pass,
  templateLiteral as Pass,
  hermesInternalDeadStore as Pass,
  optionalChain as Pass,
  objectLiteral as Pass,
  arrayLiteral as Pass,
  valueJoin as Pass,
  yieldRecovery as Pass,
  yieldLoop as Pass,
  babelAsync as Pass,
  asyncRecovery as Pass,
  switchChain as Pass,
  argumentsForm as Pass,
  literalForms as Pass,
  tryClean as Pass,
  classRecover as Pass,
  spreadRestClass as Pass,
  superCall as Pass,
  ctorThis as Pass,
  inlineNew as Pass,
  privateFields as Pass,
  methodRead as Pass,
  jsxRecover as Pass,
  objectLiteralArg as Pass,
  labelCleanLate as Pass,
  fnNaming as Pass,
  closureInline as Pass,
  regSplit as Pass,
  oldCallShapeLate,
  webDeadStore as Pass,
  closureNaming as Pass,
  varNaming as Pass,
];

const ORDERING = new Set(["after", "before", "optIn", "rerunOf", "versions", "gate", "targets", "catalogue"]);

test("L1: derived REGISTRY equals the old REGISTRY field by field", () => {
  assert.equal(REGISTRY.length, OLD_REGISTRY.length);
  OLD_REGISTRY.forEach((old, i) => {
    const neu = REGISTRY[i]!;
    const at = `#${i} ${old.name}`;
    assert.equal(neu.name, old.name, at);
    assert.equal(neu.stage, old.stage, at);
    assert.deepEqual(neu.after, old.after, `${at} after`);
    assert.deepEqual(neu.before, old.before, `${at} before`);
    // reg-split carried `optIn: false`; only `=== true` is read (enabledPasses).
    assert.equal(neu.optIn === true, old.optIn === true, `${at} optIn`);
    assert.equal(neu.rerunOf, old.rerunOf, `${at} rerunOf`);
    assert.deepEqual(neu.targets, old.targets, `${at} targets`);
    assert.deepEqual(neu.catalogue, old.catalogue, `${at} catalogue`);
    assert.equal(neu.match, old.match, `${at} match`);
    assert.equal(neu.rewrite, old.rewrite, `${at} rewrite`);
    assert.equal(neu.check, old.check, `${at} check`);
    // Every other (behaviour) field: same keys, same values by identity.
    const rest = (p: Pass): string[] => Object.keys(p).filter((k) => !ORDERING.has(k)).sort();
    assert.deepEqual(rest(neu), rest(old), `${at} keys`);
    for (const k of rest(old)) assert.equal((neu as unknown as Record<string, unknown>)[k], (old as unknown as Record<string, unknown>)[k], `${at} .${k}`);
  });
});

test("L1: every ladder gate admits exactly what the old versions closure did (hbc 80..100 x every layout)", () => {
  const gated = OLD_REGISTRY.filter((p) => p.versions !== undefined).map((p) => p.name);
  assert.equal(gated.length, 7, gated.join(","));
  assert.deepEqual(REGISTRY.filter((p) => p.gate !== undefined).map((p) => p.name), gated);
  for (const old of OLD_REGISTRY) {
    const neu = REGISTRY.find((p) => p.name === old.name)!;
    for (let v = 80; v <= 100; v++) {
      for (const l of Object.values(LayoutClass)) {
        assert.equal(gateAllows(neu.gate, v, l), old.versions === undefined ? true : old.versions(v, l), `${old.name} hbc${v}/${l}`);
      }
    }
  }
});
