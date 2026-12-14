// docs/design-async-recovery.md section 7, AR-L7 (asyncrec-trycatch-1214):
// the async handler rebuild refuses whenever the try structure is not
// proved. Synthetic negatives: the real v99 lowered factories of 1701
// `caught` (try/catch) and 1711 `tcf` (try/catch/finally), each edited at
// one protocol point, must be refused as `lowered-handler`; unedited they
// recover. 1714 `loopCatch` (a try around await in a loop) is refused too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { recoverLowered } from "../../../src/passes/async-recovery/lowered.ts";
import { tidyTries } from "../../../src/passes/gen-lowered/rebuild.ts";
import type { Stmt } from "../../../src/passes/ast.ts";
import { repoRoot } from "../../support/paths.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";

type FuncStmt = Stmt & { readonly k: "func" };
const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const code = new Map<string, string>();
const decompiled = (fixture: string): string => {
  if (!code.has(fixture)) code.set(fixture, decompile(new Uint8Array(readFileSync(join(CONSTRUCTS, fixture, "v99.hbc"))), { resolveV98Ambiguity: true, passes: { skip: ["async-recovery"] } } as Parameters<typeof decompile>[1]).code);
  return code.get(fixture)!;
};

/** The text of the lowered factory `function* _fnN(...) {...}` inside the
 *  stub `name`, decompiled with async-recovery off (balanced braces). */
function factoryText(fixture: string, name: string): string {
  const all = decompiled(fixture);
  const fn = all.search(new RegExp(`function ${name}\\(`));
  assert.ok(fn >= 0, `no shell ${name}`);
  const at = all.indexOf("function* ", fn);
  let depth = 0;
  for (let i = all.indexOf("{", at); i < all.length; i++) {
    if (all[i] === "{") depth++;
    else if (all[i] === "}" && --depth === 0) return all.slice(at, i + 1);
  }
  throw new Error("unbalanced");
}

function recover(text: string, name: string): ReturnType<typeof recoverLowered> {
  const [factory] = jsToStmts(text) as FuncStmt[];
  assert.equal(factory?.k, "func");
  const stub: FuncStmt = { k: "func", name, params: factory!.params, body: [] };
  return recoverLowered(stub, factory!);
}

/** Apply one edit; the anchor must exist exactly once. */
function edit(text: string, anchor: RegExp, to: (m: string) => string): string {
  const hits = text.match(new RegExp(anchor.source, "g")) ?? [];
  assert.equal(hits.length, 1, `anchor ${anchor} must match once`);
  return text.replace(anchor, to);
}

const refusedAsHandler = (r: ReturnType<typeof recoverLowered>, detail: RegExp): void => {
  assert.ok(r !== null && !r.ok, `expected a refusal, got ${JSON.stringify(r && r.ok)}`);
  assert.equal(r.reason, "lowered-handler");
  assert.match(r.detail, detail);
};

test("AR-L7 controls: the unedited caught and tcf factories recover", () => {
  for (const [fixture, name] of [["1701-async-lowered-fallback", "caught"], ["1711-async-try-finally-await", "tcf"]] as const) {
    const r = recover(factoryText(fixture, name), name);
    assert.ok(r !== null && r.ok, `${name}: ${JSON.stringify(r)}`);
  }
});

test("AR-L7: a try around await in a loop is refused as lowered-handler (1714 loopCatch)", () => {
  refusedAsHandler(recover(factoryText("1714-async-try-await-refused", "loopCatch"), "loopCatch"), /loop-shape/);
});

test("AR-L7: a handler state that runs code before it leaves its try is refused", () => {
  const t = edit(factoryText("1701-async-lowered-fallback", "caught"), /r6 = r14;(\s+)_e1_4 = r12;/, (m) => m.replace("r6 = r14;", 'r6 = r14; print("x");'));
  refusedAsHandler(recover(t, "caught"), /before the handler state leaves its try/);
});

test("AR-L7: an S5 throw branch inside a try that throws something other than the sent value is refused", () => {
  const t = edit(factoryText("1701-async-lowered-fallback", "caught"), /(__pc = 9;\s+r2 = r7;\s+_e1_5 = r7;\s+)throw r0;/, (m) => m.replace("throw r0;", "throw r8;"));
  refusedAsHandler(recover(t, "caught"), /S5 throw branch is not exactly a throw of the sent value into its handler/);
});

test("AR-L7: an S5 throw branch inside a try that runs user code first is refused", () => {
  const t = edit(factoryText("1701-async-lowered-fallback", "caught"), /__pc = 9;/, () => '__pc = 9; print("y");');
  refusedAsHandler(recover(t, "caught"), /S5 throw branch is not exactly a throw of the sent value into its handler/);
});

test("AR-L7: a catch that leaves its try/finally into code other than what follows the try is refused", () => {
  const t = edit(factoryText("1711-async-try-finally-await", "tcf"), /r13 = r14\(r8, r13\);(\s+)break L2;/, (m) => m.replace("break L2;", '_e4_4 = r12; print("w"); break L2;'));
  refusedAsHandler(recover(t, "tcf"), /leaves its try\/finally into different code/);
});

test("AR-L7: a catch that leaves its try/finally past code the normal path runs inside it is refused", () => {
  const t = edit(factoryText("1711-async-try-finally-await", "tcf"), /__pc = 7;(\s+)_e4_4 = r5;/, (m) => `${m} print("z");`);
  refusedAsHandler(recover(t, "tcf"), /leaves its try past other code/);
});

// tidyTries' finally fold (`try {A} catch (e) {F; throw e} F` -> `try {A}
// finally {F}`) is exact only when nothing leaves A or F early and F does
// not read the catch binding.
const call = (f: string, ...args: string[]): Stmt => ({ k: "expr", expr: { k: "call", callee: { k: "ident", name: f }, args: args.map((name) => ({ k: "ident", name })) } });
const tryCatch = (block: Stmt[], handler: Stmt[]): Stmt => ({ k: "try", block, param: "e", handler: [...handler, { k: "throw", arg: { k: "ident", name: "e" } }] });
const ret: Stmt = { k: "return", arg: null };

test("tidyTries folds catch+rethrow followed by the same code into finally", () => {
  const out = tidyTries([tryCatch([call("a")], [call("f")]), call("f"), ret]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { k: "try", block: [call("a")], param: null, handler: [], hasCatch: false, finalizer: [call("f")] });
});

test("tidyTries does not fold when the try block returns early (finally would run on that path too)", () => {
  const block: Stmt[] = [{ k: "if", test: { k: "ident", name: "c" }, then: [ret], else: [] }, call("a")];
  const out = tidyTries([tryCatch(block, [call("f")]), call("f"), ret]);
  assert.equal(out.length, 3);
  assert.equal((out[0] as { param: string | null }).param, "e");
});

test("tidyTries does not fold when the copy reads the catch binding", () => {
  const out = tidyTries([tryCatch([call("a")], [call("f", "e")]), call("f", "e"), ret]);
  assert.equal(out.length, 3);
  assert.equal((out[0] as { param: string | null }).param, "e");
});
