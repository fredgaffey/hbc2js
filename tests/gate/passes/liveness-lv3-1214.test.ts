// Landing LV3 of the liveness plan (landing-plan-liveness-v2): the sentinel
// sees strict throws from rewrite/check (review-livefix F5), an out-of-range
// index is a stray query (prelanding-liveness 3e), the census observer hook,
// and the ratchet scanners catch every spelling review F6 listed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stmt } from "../../../src/emit/ast.ts";
import { applyAstPasses, liveAfter, regDeadAfter, regThrowLive } from "../../../src/passes/ast.ts";
import { livenessStrayQueries, resetLivenessStrayQueries, setLivenessObserver, setLivenessStrict, type LivenessQuery } from "../../../src/passes/liveness.ts";
import type { Pass, PassContext } from "../../../src/passes/types.ts";
import { Hbc2jsError } from "../../../src/errors.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";
import { strictRun } from "../../support/liveness-sentinel.ts";
import { directImports, helperDefs, legacyImports, negThrowLiveUses } from "../../support/liveness-scan.ts";

const strictly = <T>(fn: () => T): T => {
  setLivenessStrict(true);
  try {
    return fn();
  } finally {
    setLivenessStrict(false);
  }
};

const base = { analysis: null as unknown as PassContext["analysis"], functionIndex: 0, cfg: {} as PassContext["cfg"], hbcVersion: 99, layoutClass: "hbc99" as PassContext["layoutClass"], diagnostic: () => {} };

/** A pass that fires once on the function body and asks liveness about a
 *  `slice` copy (a stray list) in `rewrite` or `check`. */
function strayPass(where: "rewrite" | "check"): Pass<readonly Stmt[]> {
  const ask = (ctx: PassContext): void => void regDeadAfter(ctx.fnBody!, ctx.fnBody!.slice(), 0, "r1");
  return {
    name: "lv3-stray", stage: "B", targets: [], catalogue: [],
    match: (node, ctx) => (node === ctx.fnBody && node.length > 1 ? { root: node, nodes: [node], data: null, at: { functionIndex: 0, offset: 0 } } : null),
    rewrite: (m, ctx) => (where === "rewrite" && ask(ctx), m.root.slice(1)),
    check: (_b, _a, ctx) => (where === "check" && ask(ctx), { ok: true }),
  } as Pass<readonly Stmt[]>;
}

for (const where of ["rewrite", "check"] as const) {
  test(`LV3 / review F5: a strict throw inside ${where} (wrapped as E_PASS_CRASH) is reported as "threw"`, () => {
    let escaped: unknown;
    const { rows } = strictly(() => strictRun("fake", () => {
      try {
        applyAstPasses(jsToStmts("r1 = 1; return r1;"), [strayPass(where)], base);
      } catch (e) {
        escaped = e;
        throw e;
      }
    }));
    assert.ok(escaped instanceof Hbc2jsError, "the driver wraps the rung's throw");
    assert.deepEqual(rows, ["fake: threw 1x (match, rewrite or check)"]);
    resetLivenessStrayQueries();
  });
}

test("LV3 / prelanding 3e: an out-of-range or non-integer index is a stray query", () => {
  const f = jsToStmts("r1 = 1; r2 = r1; return r2;");
  for (const i of [-1, 0, 1, 2]) {
    resetLivenessStrayQueries();
    strictly(() => (regDeadAfter(f, f, i, "r1"), liveAfter(f, f, i)));
    assert.equal(livenessStrayQueries(), 0, `i=${i} is in range`);
  }
  for (const i of [-2, 3, 7, 0.5, Number.NaN]) {
    assert.throws(() => strictly(() => regDeadAfter(f, f, i, "r1")), /index/, `regDeadAfter i=${i}`);
    assert.throws(() => strictly(() => liveAfter(f, f, i)), /index/, `liveAfter i=${i}`);
    resetLivenessStrayQueries();
    regDeadAfter(f, f, i, "r1"); // outside strict mode: counted, legacy answer kept
    assert.equal(livenessStrayQueries(), 1, `i=${i} counted`);
  }
  resetLivenessStrayQueries();
});

test("LV3 census hook: the observer sees each query and its answer; null turns it off", () => {
  const f = jsToStmts("r1 = 1; r2 = r1; return r2;");
  const seen: LivenessQuery[] = [];
  const prev = setLivenessObserver((q) => seen.push(q));
  try {
    regDeadAfter(f, f, 0, "r1");
    regThrowLive(f, f, "r1");
    liveAfter(f, f, 1);
  } finally {
    setLivenessObserver(prev);
  }
  assert.equal(prev, null, "no observer outside the census");
  assert.deepEqual(seen.map((q) => [q.api, q.reg, q.answer instanceof Set ? [...q.answer] : q.answer]), [
    ["regDeadAfter", "r1", false],
    ["regThrowLive", "r1", false],
    ["liveAfter", undefined, ["r2"]],
  ]);
  setLivenessObserver(null);
  regDeadAfter(f, f, 0, "r1");
  assert.equal(seen.length, 3);
});

test("LV3 ratchet scanners / review F6: every negated or stored regThrowLive spelling counts", () => {
  const bad = [
    "if (!regThrowLive(f, l, r)) return null;",
    "if (regThrowLive(f, l, r) === false) return null;",
    "if (regThrowLive(f, l, r) == false) x();",
    "const t = regThrowLive(f, l, r);\nif (!t) drop();",
    "return regThrowLive(f, l, r) ? keep() : drop();",
    "return regThrowLive(f, l, r);",
    "if (ok && !regThrowLive(f, l, r)) drop();",
    "if (!(regThrowLive(f, l, r))) drop();",
    "if (A.regThrowLive(f, l, r) !== true) drop();",
    'import { regThrowLive as throwLive } from "../ast.ts";',
  ];
  for (const s of bad) assert.equal(negThrowLiveUses(s).length, 1, s);
  const good = [
    "if (regThrowLive(f, l, r)) return null;",
    "if (other(x) || regThrowLive(f, l.slice(0, (2)), r)) return null;",
    "while (regThrowLive(f, l, r) && more()) step();",
    "// if (!regThrowLive(f, l, r)) return;",
    "/* const t = regThrowLive(f, l, r) */",
    "export function regThrowLive(fnBody, list, reg) {}",
  ];
  for (const s of good) assert.deepEqual(negThrowLiveUses(s), [], s);
});

test("LV3 ratchet scanners: direct imports ignore comments; helpers include arrows and odd names; legacy via namespace/re-export", () => {
  assert.deepEqual(directImports('// see import { x } from "../liveness.ts"\n/* from "../ast-walk.ts" */'), []);
  assert.deepEqual(directImports('import * as L from "../liveness.ts";\nexport { y } from "../../passes/ast-walk.ts";\nawait import("../liveness.ts");'), ["../liveness.ts", "../../passes/ast-walk.ts", "../liveness.ts"]);
  assert.deepEqual(
    helperDefs("function regIsDead(a) {}\nconst storeLive = (a: number): boolean => a > 0;\nlet deadHere = function () {};\nconst unreadAfter = x => x;\nfunction tryDA<T>(x: T) {}\nconst rewrittenLater = async (s) => s;\nconst plain = (a) => a;\n// function fakeDead() {}"),
    ["regIsDead", "tryDA", "storeLive", "deadHere", "unreadAfter", "rewrittenLater"],
  );
  const legacy = ["exceptionLiveRegisters", "continuationAfter"];
  assert.deepEqual(legacyImports('import * as A from "../ast.ts";\nA.exceptionLiveRegisters(f, l); A.walk(x);', legacy), ["exceptionLiveRegisters"]);
  assert.deepEqual(legacyImports('export { continuationAfter } from "../ast.ts";\nimport { type exceptionLiveRegisters as e } from "../ast.ts";', legacy), ["continuationAfter", "exceptionLiveRegisters"]);
});
