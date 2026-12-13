// P-1 F2 (design/p1-f2-null-certificate.md): a stage-B pass may hand the
// driver a *null certificate* right after `match(list, ctx)` returned null.
// While the certificate `holds` and the list keeps its identity, the driver
// skips the re-match and replays the recorded `ctx.refuse` calls instead.
// expr-rebuild is the first adopter: its certificate is the whole-function
// facts the null match consulted (DB register-use counts, EX exception-live
// registers, RJ rejectedCandidates identity), each with its yes/no outcome.
// Exactness is the point: an optimistic certificate silently skips a fold.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { printProgram } from "../../../src/emit/print.ts";
import { _nullCertStatsForTests, _resetNullCertStatsForTests, _setNullCertificatesForTests, _setNullCertRefusalSpyForTests, applyAstPasses } from "../../../src/passes/ast.ts";
import type { AstApplyResult } from "../../../src/passes/ast.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import { _classifyCallsForTests, _resetClassifyCallsForTests, match as exprMatch } from "../../../src/passes/expr-rebuild/match.ts";
import type { Pass, PassContext } from "../../../src/passes/types.ts";

type StmtPass = Pass<readonly Stmt[]>;

const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const call = (callee: Expr, args: readonly Expr[]): Expr => ({ k: "call", callee, args });
const callN = (name: string, ...args: Expr[]): Expr => call(id(name), args);
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const ifThen = (test: Expr, then: readonly Stmt[]): Stmt => ({ k: "if", test, then, else: [] }) as Stmt;

const baseCtx: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> = {
  analysis: null as unknown as PassContext["analysis"],
  functionIndex: 0,
  cfg: { generator: { info: { era: "none", kind: "normal" } } } as unknown as PassContext["cfg"],
  hbcVersion: 94,
  layoutClass: "hbc94" as PassContext["layoutClass"],
  diagnostic: () => {},
};

function run(body: readonly Stmt[], passes: readonly StmtPass[], certs: boolean): AstApplyResult {
  _setNullCertificatesForTests(certs);
  try {
    return applyAstPasses(body, passes, baseCtx);
  } finally {
    _setNullCertificatesForTests(true);
  }
}

function withEnv<T>(name: string, value: string | undefined, f: () => T): T {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return f();
  } finally {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  }
}

/** Certificates on vs off: same body, applied, abandoned, diagnostics. */
function assertOnOffEqual(body: readonly Stmt[], passes: readonly StmtPass[] = [exprRebuild]): AstApplyResult {
  const off = run(body, passes, false);
  const on = run(body, passes, true);
  assert.equal(printProgram(on.body), printProgram(off.body), "body differs with certificates on");
  assert.deepEqual(on.applied, off.applied, "applied differs");
  assert.deepEqual(on.abandoned, off.abandoned, "abandoned differs");
  assert.deepEqual(on.diagnostics, off.diagnostics, "diagnostics differ");
  const shadow = withEnv("HBC2JS_PERF_SHADOW", "1", () => run(body, passes, true));
  assert.equal(printProgram(shadow.body), printProgram(off.body), "body differs with HBC2JS_PERF_SHADOW=1");
  assert.deepEqual(shadow.diagnostics, off.diagnostics, "diagnostics differ with HBC2JS_PERF_SHADOW=1");
  return on;
}

/** Test 1's shape: M inner `if (c) { rA_k = x_k(); }` lists refused not-dead
 *  (each read once later at root), then K root folds `rB_k = y_k(); z(rB_k);`. */
function countedBody(m: number, k: number): readonly Stmt[] {
  const out: Stmt[] = [];
  for (let a = 0; a < m; a++) out.push(ifThen(id("c"), [assign(`r${a}`, callN(`x${a}`))]));
  for (let a = 0; a < m; a++) out.push(exprStmt(callN("use", id(`r${a}`))));
  for (let b = 0; b < k; b++) out.push(assign(`r${m + b}`, callN(`y${b}`)), exprStmt(callN("z", id(`r${m + b}`))));
  return out;
}

/** Test 3: the inner store's DB fact flips once the root self-move (R1c) of
 *  the same register is deleted (writes 2 -> 1, reads 1 -> 0). */
function dbFlipBody(): readonly Stmt[] {
  return [ifThen(id("c"), [assign("r1", callN("e"))]), assign("r1", id("r1")), exprStmt(callN("done"))];
}

/** Test 4: the try block's first store is exception-live through the
 *  continuation read `r9 = r1`; deleting that dead store (R1b) clears EX. */
function exFlipBody(): readonly Stmt[] {
  return [
    { k: "try", block: [assign("r1", callN("e")), exprStmt(callN("f")), assign("r1", callN("g")), exprStmt(callN("use", id("r1")))], param: null, handler: [exprStmt(callN("h"))] } as Stmt,
    assign("r9", id("r1")),
    exprStmt(callN("done")),
  ];
}

/** Test 5/7: folding `r13 = f()` past a program-level `Reflect.apply` read
 *  is the candidate the effect-sequence prefilter rejects (classify accepts
 *  it; prefilter-classes test). */
function rejectedPair(store: Stmt): readonly Stmt[] {
  const userReflect: Expr = { k: "ident", name: "Reflect", global: true };
  return [store, exprStmt(call(member(userReflect, "apply"), [id("r17"), id("r1"), { k: "array", elements: [id("r13")] } as Expr]))];
}

test("F2 counted: unchanged inner null lists are not re-classified after every root fold", () => {
  const M = 300;
  const K = 300;
  const body = countedBody(M, K);
  _resetClassifyCallsForTests();
  _resetNullCertStatsForTests();
  // Shadow mode re-runs every certified match by design: count without it.
  const r = withEnv("HBC2JS_PERF_SHADOW", undefined, () => run(body, [exprRebuild], true));
  const calls = _classifyCallsForTests();
  const stats = _nullCertStatsForTests();
  assert.equal(r.applied.length, K, "every root pair folds");
  assert.ok(calls <= 3 * (M + K), `classifySite calls ${calls} > 3*(M+K) = ${3 * (M + K)} (about M*K without certificates)`);
  assert.ok(stats.hits >= M * (K - 1), `certificate hits ${stats.hits} < M*(K-1) = ${M * (K - 1)}`);
});

test("F2 on/off differential: synthetic bodies give identical results with certificates on, off and shadowed", () => {
  for (const body of [countedBody(20, 20), dbFlipBody(), exFlipBody(), [ifThen(id("c"), rejectedPair(assign("r13", callN("f")))), assign("r4", callN("q")), exprStmt(callN("use", id("r4")))]]) {
    assertOnOffEqual(body);
  }
});

test("F2 DB flip: a fold that drops a register's other write invalidates the inner certificate", () => {
  _resetNullCertStatsForTests();
  const on = assertOnOffEqual(dbFlipBody());
  const out = printProgram(on.body);
  assert.doesNotMatch(out, /r1 = /, `both r1 stores must be gone:\n${out}`);
  assert.ok(_nullCertStatsForTests().misses >= 1, "the inner certificate must have missed");
});

test("F2 EX flip: deleting the only continuation read clears the exception-live fact", () => {
  _resetNullCertStatsForTests();
  const on = assertOnOffEqual(exFlipBody());
  const out = printProgram(on.body);
  assert.doesNotMatch(out, /r1 = e\(\)/, `the first try-block store must fold once r9 = r1 is gone:\n${out}`);
  assert.ok(_nullCertStatsForTests().misses >= 1, "the try-block certificate must have missed");
});

test("F2 RJ identity: another list overwriting rejectedCandidates for a shared store breaks the certificate", () => {
  const shared = assign("r13", callN("f"));
  const listA = rejectedPair(shared);
  const listB = rejectedPair(shared); // same store object, structurally equal but distinct window
  const ctxA = { ...baseCtx, applied: [], fnBody: listA } as PassContext;
  const ctxB = { ...baseCtx, applied: [], fnBody: listB } as PassContext;
  assert.equal(exprMatch(listA, ctxA), null);
  const certA = exprRebuild.nullCertificate!(listA, ctxA);
  assert.ok(certA !== undefined, "a null match issues a certificate");
  assert.equal(certA.holds(ctxA), true, "nothing changed yet");
  assert.equal(exprMatch(listB, ctxB), null);
  assert.equal(certA.holds(ctxA), false, "list B replaced the rejected window of the shared store");
  assert.equal(exprRebuild.nullCertificate!(listA, ctxB), undefined, "no hand-over for a list the last match did not see");
});

test("F2 same-fnBody fast path: after a check refusal every other null list hits", () => {
  let failed = 0;
  const failFirst: StmtPass = {
    ...(exprRebuild as unknown as StmtPass),
    check: (before, after, ctx) => {
      if (failed++ === 0) return { ok: false, reason: "test refusal" };
      return exprRebuild.check(before as never, after as never, ctx);
    },
  };
  const body = countedBody(10, 3);
  _resetNullCertStatsForTests();
  const r = run(body, [failFirst], true);
  failed = 0;
  const off = run(body, [failFirst], false);
  assert.equal(printProgram(r.body), printProgram(off.body));
  assert.deepEqual(r.diagnostics, off.diagnostics);
  assert.equal(r.abandoned.length, 1);
  // Round 1 issues 10 certificates, the refused round's re-scan hits all 10.
  assert.ok(_nullCertStatsForTests().hits >= 10, `hits ${_nullCertStatsForTests().hits}`);
});

test("F2 refusal replay: W_PASS_REFUSED is identical and the replay equals the recorded sequence", () => {
  const body: Stmt[] = [
    ifThen(id("c"), [assign("r20", callN("__hbc_b_apply", id("F"), id("arr"), id("undefined"))), exprStmt(callN("s", id("r20")))]),
    ifThen(id("c"), rejectedPair(assign("r13", callN("f")))),
  ];
  for (let b = 0; b < 3; b++) body.push(assign(`r${30 + b}`, callN(`y${b}`)), exprStmt(callN("z", id(`r${30 + b}`))));
  const recorded = new Map<readonly Stmt[], string>();
  const replays: [string, string][] = [];
  _setNullCertRefusalSpyForTests((kind, list, refusals) => {
    const key = JSON.stringify(refusals.map(([, r]) => r));
    if (kind === "recorded") recorded.set(list, key);
    else replays.push([recorded.get(list) ?? "<none>", key]);
  });
  try {
    const on = withEnv("HBC2JS_PERF_SHADOW", undefined, () => assertOnOffEqual(body)); // shadow re-matches instead of replaying
    assert.ok(on.diagnostics.some((d) => d.code === "W_PASS_REFUSED" && /spread-staging/.test(d.message)), "spread-staging refusal reported");
    assert.ok(on.diagnostics.some((d) => d.code === "W_PASS_REFUSED" && /effect-check-prefilter/.test(d.message)), "effect-check-prefilter refusal reported");
  } finally {
    _setNullCertRefusalSpyForTests(undefined);
  }
  assert.ok(replays.length > 0, "some certificate was replayed");
  assert.ok(replays.some(([, k]) => k !== "[]"), "a non-empty refusal sequence was replayed");
  for (const [want, got] of replays) assert.equal(got, want);
});

test("F2 shadow is live: an optimistic certificate throws E_PASS_CRASH under HBC2JS_PERF_SHADOW=1", () => {
  const inner: Stmt[] = [exprStmt(callN("a"))];
  const body: readonly Stmt[] = [ifThen(id("c"), inner), exprStmt(callN("b")), exprStmt(callN("b"))];
  let innerCalls = 0;
  const liar: StmtPass = {
    name: "liar-test",
    stage: "B",
    targets: [],
    catalogue: [],
    match: (list, ctx) => {
      if (list === inner && innerCalls++ === 0) return null;
      if (list === inner || (list !== inner && list.length === 3 && list === ctx.fnBody)) return { root: list, nodes: [list], data: null, at: { functionIndex: 0, offset: 0 } };
      return null;
    },
    rewrite: (m) => (m.root === inner ? [exprStmt(callN("a2"))] : (m.root as readonly Stmt[]).slice(0, 2)),
    check: () => ({ ok: true }),
    nullCertificate: () => ({ holds: () => true }),
  };
  withEnv("HBC2JS_PERF_SHADOW", "1", () => {
    assert.throws(() => run(body, [liar], true), (e: Error & { code?: string }) => e.code === "E_PASS_CRASH" && /null-certificate mismatch/.test(e.message));
  });
});

test("F2 budget unchanged: W_PASS_BUDGET fires at the same round with certificates on and off", () => {
  withEnv("HBC2JS_AST_PASS_WORK", "5000", () => {
    const on = assertOnOffEqual(countedBody(40, 40));
    assert.ok(on.diagnostics.some((d) => d.code === "W_PASS_BUDGET"), "the small budget must fire");
  });
});

test("F6 lastNull is cleared once read: a second nullCertificate call for the same list yields nothing", () => {
  const list: readonly Stmt[] = [exprStmt(callN("a"))];
  const ctx = { ...baseCtx, applied: [], structured: null, parentOf: null, fnBody: list } as unknown as PassContext;
  assert.equal(exprMatch(list, ctx), null);
  assert.notEqual(exprRebuild.nullCertificate!(list, ctx), undefined);
  assert.equal(exprRebuild.nullCertificate!(list, ctx), undefined);
});

test("F6 a throw inside nullCertificate is reported as such, not as a match throw", () => {
  const body: readonly Stmt[] = [exprStmt(callN("a"))];
  const bad: StmtPass = {
    name: "cert-thrower",
    stage: "B",
    targets: [],
    catalogue: [],
    match: () => null,
    rewrite: (m) => m.root as readonly Stmt[],
    check: () => ({ ok: true }),
    nullCertificate: () => {
      throw new Error("boom");
    },
  };
  assert.throws(() => run(body, [bad], true), (e: Error) => /threw in nullCertificate: boom/.test(e.message) && !/threw in match/.test(e.message));
});

test("F2 env-slot-before-impure (land14/huntf-1214): the refusal rests on list-local inputs only, so it is certified and replayed", () => {
  // match.ts reads only `list[j]`/`value` for this reason (no fnBody fact), so
  // the certificate needs no extra fact; the refusal must still surface
  // identically when the null verdict is replayed from the certificate.
  const envShape = [
    assign("r5", callN("f", id("r3"))),
    assign("r0", callN("g", id("_e1_0"), id("r5"))),
    exprStmt(callN("use", id("r0"))),
  ];
  const body: Stmt[] = [ifThen(id("c"), envShape), ifThen(id("c"), rejectedPair(assign("r13", callN("f"))))];
  for (let b = 0; b < 3; b++) body.push(assign(`r${30 + b}`, callN(`y${b}`)), exprStmt(callN("z", id(`r${30 + b}`))));
  const replays: [string, string][] = [];
  const recorded = new Map<readonly Stmt[], string>();
  _setNullCertRefusalSpyForTests((kind, list, refusals) => {
    const key = JSON.stringify(refusals.map(([, r]) => r));
    if (kind === "recorded") recorded.set(list, key);
    else replays.push([recorded.get(list) ?? "<none>", key]);
  });
  try {
    const on = withEnv("HBC2JS_PERF_SHADOW", undefined, () => assertOnOffEqual(body));
    assert.ok(on.diagnostics.some((d) => d.code === "W_PASS_REFUSED" && /env-slot-before-impure/.test(d.message)), "env-slot-before-impure refusal reported");
  } finally {
    _setNullCertRefusalSpyForTests(undefined);
  }
  assert.ok(replays.some(([, k]) => k.includes("env-slot-before-impure")), "the env-slot refusal was replayed from a certificate");
  for (const [want, got] of replays) assert.equal(got, want);
});
