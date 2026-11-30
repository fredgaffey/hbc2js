// ACCEPTANCE: `try-tail` (stage A, CF-preserving; spec 22 section 8). The
// structurer leaves the fall-through code after a protected region (the
// normal-path copy of a `finally`, or the statements after the `try` hermesc
// laid out as the region's fall-through) inside the lexical `try`, so the
// emitter guards the handler with `if (!(__pc >= lo && __pc <= hi))` and
// tracks `__pc` in every block. `try-tail` moves that trailing suffix out of
// the `try` when the handler cannot complete normally. Found by the
// pcclean-1130 residue count (rn-template: 35 of 52 surviving guards).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const DIR = join(repoRoot(), "tests", "fixtures", "constructs", "610-try-tail-overreach");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function fnText(code: string, name: string): string {
  const start = code.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} printed`);
  const next = code.indexOf("\n    function ", start + 1);
  return code.slice(start, next < 0 ? undefined : next);
}
const guards = (s: string): number => (s.match(/if \(!\(__pc >= /g) ?? []).length;
const pcRefs = (s: string): number => (s.match(/__pc\b/g) ?? []).length;

for (const v of [84, 94, 96, 98, 99]) {
  test(`try-tail: 610 v${v} hoists the over-reaching tail out of the try`, (t) => {
    const hbc = join(DIR, `v${v}.hbc`);
    if (!existsSync(hbc)) return t.skip("not compiled at this version");
    const bytes = new Uint8Array(readFileSync(hbc));
    const on = decompile(bytes, { resolveV98Ambiguity: true }).code;
    const off = decompile(bytes, { resolveV98Ambiguity: true, passes: { skip: ["try-tail"] } }).code;
    // `plain`: the only guard was the tail's; with it gone nothing reads `__pc`.
    assert.equal(pcRefs(fnText(on, "plain")), 0);
    assert.ok(pcRefs(fnText(off, "plain")) > 0, "baseline still has the residue");
    // `guarded`: the inner tries lose their guards; the outer one (the catch body's
    // own uncovered finally copy) is genuinely needed and stays.
    assert.equal(guards(fnText(on, "guarded")), 1);
    assert.ok(guards(fnText(off, "guarded")) > 1);
    assert.ok(pcRefs(on) < pcRefs(off));
    const vm = findHermesVm(96);
    if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-try-tail-"));
    try {
      const file = join(tmp, "out.js");
      writeFileSync(file, on);
      assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(DIR, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

// Hand-built IR: the refusals and the checker's independent obligations.
const blk = (b: number): Any => ({ k: "block", cfgBlock: b });
const ctxFor = (bodyBlocks: number[]): Any => ({
  functionIndex: 0,
  structured: { graph: { cfg: { regions: [{ bodyBlocks: new Set(bodyBlocks) }] }, blocks: [0, 1, 2, 3].map((id) => ({ block: { start: id, instructions: [{ name: "Call", operands: [] }] } })) } },
});
const tryOf = (body: Any[], handler: Any): Any => ({ k: "try", region: 0, cfgBlock: 0, body: { k: "seq", body }, handler, catchRegister: 0 });

test("try-tail: refuses when the handler can complete normally, or nothing trails the region", async () => {
  const { match } = (await import("../../../src/passes/try-tail/match.ts")) as Any;
  const ctx = ctxFor([1]);
  assert.equal(match(tryOf([blk(1), blk(2)], blk(3)), ctx), null, "handler falls through: the tail would run after it");
  assert.equal(match(tryOf([blk(2), blk(1)], { k: "return", cfgBlock: 3 }), ctx), null, "region block is last: nothing to hoist");
  assert.notEqual(match(tryOf([blk(1), blk(2)], { k: "return", cfgBlock: 3 }), ctx), null);
  // a handler ending in a nested try whose body and handler both leave
  const nested = { k: "seq", body: [blk(3), { k: "try", region: 0, cfgBlock: 3, body: { k: "return", cfgBlock: 3 }, handler: { k: "break", label: 0 }, catchRegister: 1 }] };
  assert.notEqual(match(tryOf([blk(1), blk(2)], nested), ctx), null);
});

test("try-tail: checker rejects a rewrite that moved a region block or a handler that falls through", async () => {
  const { check } = (await import("../../../src/passes/try-tail/check.ts")) as Any;
  const ctx = ctxFor([1]);
  const handler = { k: "return", cfgBlock: 3 };
  const before = tryOf([blk(1), blk(2)], handler);
  const good = { k: "seq", body: [{ ...before, body: before.body.body[0] }, before.body.body[1]] };
  assert.equal(check(before, good, ctx).ok, true);
  const before2 = tryOf([blk(2), blk(1)], handler);
  const bad = { k: "seq", body: [{ ...before2, body: before2.body.body[0] }, before2.body.body[1]] };
  assert.equal(check(before2, bad, ctx).ok, false);
  const falls = tryOf([blk(1), blk(2)], blk(3));
  assert.equal(check(falls, { k: "seq", body: [{ ...falls, body: falls.body.body[0] }, falls.body.body[1]] }, ctx).ok, false);
});
