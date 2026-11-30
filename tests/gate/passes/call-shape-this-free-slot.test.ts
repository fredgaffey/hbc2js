// call-shape R3j (docs/specs/passes/04-call-shape.md section 4): hermesc
// passes a junk receiver (`LoadConstZero`) when it calls a closure it knows
// never reads `this`. On react-navigation-example that left over a thousand
// `Reflect.apply(_eN_k, 0, [...])` calls whose callee is an env slot. The
// framework fact `ctx.module.thisFreeSlot` (src/analysis/this-free.ts) proves
// that every value stored into the slot is a this-free closure, and
// call-shape then prints the plain call.
//
// Fixture 661: `helper` (recursive, so it is not inlined) is called through
// its own env slot with a junk receiver; `receiver` reads `this` and must
// never count as this-free.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { analyseModule } from "../../../src/cfg/index.ts";
import { decodeFunction } from "../../../src/disasm/decode.ts";
import { isThisFree, thisFreeSlots } from "../../../src/analysis/this-free.ts";
import type { Expr } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { expr } from "../../../src/emit/print.ts";
import { classifyNode } from "../../../src/passes/call-shape/match.ts";

const call = (callee: Expr, args: readonly Expr[]): Expr => ({ k: "call", callee, args });
const reflectApply = (F: Expr, T: Expr, args: readonly Expr[]): Expr & { k: "call" } =>
  call({ k: "member", obj: id("Reflect"), prop: lit("apply"), computed: false }, [F, T, { k: "array", elements: args }]) as Expr & { k: "call" };
const facts = (yes: string) => ({ thisFreeSlot: (env: number, slot: number) => `${env}:${slot}` === yes });

test("R3j: an env-slot callee proved this-free folds whatever pure receiver hermesc passed", () => {
  for (const T of [lit("0"), lit("1"), id("r5")]) {
    const r = classifyNode(reflectApply(id("_e3_4"), T, [id("x")]), [], undefined, facts("3:4"));
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.rule, "R3j");
    assert.equal(expr(r.replacement, 0), "_e3_4(x)");
  }
});

test("R3j negative: no fact, another slot's fact, an impure receiver, or a non-slot callee refuse", () => {
  assert.deepEqual(classifyNode(reflectApply(id("_e3_4"), lit("0"), []), []), { ok: false, reason: "unproven-this" });
  assert.deepEqual(classifyNode(reflectApply(id("_e3_4"), lit("0"), []), [], undefined, facts("3:5")), { ok: false, reason: "unproven-this" });
  assert.deepEqual(classifyNode(reflectApply(id("_e3_4"), call(id("g"), []), []), [], undefined, facts("3:4")), { ok: false, reason: "unproven-this" });
  assert.deepEqual(classifyNode(reflectApply(id("helper"), lit("0"), []), [], undefined, facts("3:4")), { ok: false, reason: "unproven-this" });
});

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "661-this-free-slot-callee");

for (const v of [84, 94, 96, 98, 99] as const) {
  const hbc = join(dir, `v${v}.hbc`);
  test(`661-this-free-slot-callee v${v}: helper/twice/inner are this-free, receiver is not`, (t) => {
    if (!existsSync(hbc)) return t.skip(`v${v} not compiled`);
    const r = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: { none: true } });
    const mod = r.module;
    const byName = new Map<string, boolean>();
    for (let i = 0; i < mod.functions.length; i++) byName.set(mod.functions[i]!.name, isThisFree(decodeFunction(mod, i)));
    if (byName.has("receiver")) assert.equal(byName.get("receiver"), false);
    assert.equal(byName.get("helper"), true);
    assert.equal(byName.get("inner"), true);
    assert.ok(thisFreeSlots(analyseModule(mod)).size > 0);
  });

  test(`661-this-free-slot-callee v${v}: no env-slot Reflect.apply survives; output prints expected.txt`, (t) => {
    if (!existsSync(hbc)) return t.skip(`v${v} not compiled`);
    const r = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true });
    assert.doesNotMatch(r.code, /Reflect\.apply\(_e\d+_\d+,/);
    const vm = findHermesVm(96);
    if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-r3j-"));
    try {
      const file = join(tmp, "out.js");
      writeFileSync(file, r.code);
      assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("isThisFree negative: a function that reads `this` (fixture 160's strict `describe`, LoadParam 0) is not this-free", () => {
  const p = join(repoRoot(), "tests", "fixtures", "constructs", "160-receiverless-member-call", "v98.hbc");
  const r = decompile(new Uint8Array(readFileSync(p)), { resolveV98Ambiguity: true, passes: { none: true } });
  const i = r.module.functions.findIndex((f) => f.name === "describe");
  assert.ok(i >= 0);
  assert.equal(isThisFree(decodeFunction(r.module, i)), false);
});
