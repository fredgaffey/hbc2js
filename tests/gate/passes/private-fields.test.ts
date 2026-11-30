// ACCEPTANCE: docs/BUGS.md 2026-09-01 row "class private fields" (bucket
// `diff:GetOwnPrivateBySym/GetByVal`) -- rung `private-fields` (stage B),
// docs/specs/passes/24-class-recover.md's private-name follow-up.
//
// History, because it is the whole reason this file's fixture case reads the
// way it does. T2 equivalence (tests/gate/decompile/equivalence.test.ts)
// found this rung's first landing UNSAFE: `AddOwnPrivateBySym`'s install
// always runs inside the constructor, and every constructor this codebase
// decompiled at the time built a *separate* plain object via
// `Object.create(new.target.prototype)` and explicitly `return`ed it -- the
// real `this` was never referenced at all. A native `#name = v;` field write
// only succeeds on an object that received the class's private-field brand
// during ITS OWN [[Construct]], so folding the install into a class-field
// declaration there silently changed behaviour: `r1.#balance = v` throws
// `TypeError: Cannot write private member #balance to an object whose class
// did not declare it` (trace diverged at record 0, the `new BankAccount(...)`
// call). `match.ts`'s `isThisArg` therefore requires the install's own target
// to resolve to literal `this`, and the rung refused everywhere.
//
// The `ctor-this` rung (docs/specs/passes/26-ctor-this.md, landed 2026-09-05)
// removes the stand-in: in a recovered BASE class it proves the allocated
// object IS the receiver the language binds to `this` and substitutes it. So
// `isThisArg` now holds on fixture 35 and this rung folds it for real -- the
// fixture case below asserts the `#name` syntax, and T2 at v99 is what proves
// it runs. The hand-built refusal cases stay exactly as they were: the
// `isThisArg` guard is unchanged, it is its *input* that changed.
//
// Rung-owned properties only (CLAUDE.md testing rules / CONSOLIDATION section
// B item 7). No whole-output string comparison against the shared fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const FIXTURE = join(repoRoot(), "tests", "fixtures", "constructs", "35-class-private-fields");
const js = (version: "v98" | "v99", mode: "on" | "none" = "on"): string =>
  decompile(new Uint8Array(readFileSync(join(FIXTURE, `${version}.hbc`))), {
    resolveV98Ambiguity: true,
    passes: mode === "none" ? { none: true } : {},
  }).code;

for (const version of ["v98", "v99"] as const) {
  test(`private-fields: ${version} folds fixture 35's #balance/#history into real private syntax (ctor-this made the install target literal 'this')`, () => {
    const on = js(version);
    // The two instance fields fold: a real declaration in the class body and
    // real `.#name` accesses in the methods that read them.
    assert.match(on, /#balance/);
    assert.match(on, /\.#balance\b/);
    assert.match(on, /\.#history\b/);
    // ...and the symbol-keyed lowering of those two names is gone.
    assert.doesNotMatch(on, /Symbol\("#balance"\)/);
    assert.doesNotMatch(on, /Symbol\("#history"\)/);
    // The private *method* `#record` and its `PrivateIsIn` brand check are
    // not folded by this rung (it owns field declarations and field
    // accesses only); the class brand symbol survives as a Symbol, which is
    // exactly the shape the checker's "no new free name" obligation allows.
    assert.match(on, /Symbol\("BankAccount"\)/);
    // Regression (this landing): dropping an alias store in its `k:"init"`
    // spelling must not take the register's declaration with it while a
    // later statement still assigns it -- `withdraw`'s `r0` is reassigned to
    // `globalThis` on the throwing arm, and an undeclared assignment inside
    // a class body (always strict) is a ReferenceError.
    for (const m of on.matchAll(/^\s*(\w+) = globalThis;$/gm)) {
      const name = m[1]!;
      assert.match(on, new RegExp(`let (\\w+, )*${name}\\b`), `${name} is assigned but never declared`);
    }
  });
}

test("private-fields: --passes=none reproduces the M4 baseline (PL-05)", () => {
  for (const version of ["v98", "v99"] as const) {
    const code = js(version, "none");
    assert.match(code, /Symbol\("#balance"\)/);
    assert.doesNotMatch(code, /\.#balance\b/);
  }
});

// Hand-built AST cases, same style as class-recover's own unit tests: they
// exercise `foldAll` directly so the *positive* path (a genuinely safe
// install, one that targets literal `this`) has coverage even though no
// committed fixture's constructor shape can reach it today.
const sym = (n: string) => ({ k: "call", callee: { k: "ident", name: "Symbol" }, args: [{ k: "lit", text: `"${n}"` }] });
const install = (obj: Any, key: string, value: Any) => ({
  k: "expr",
  expr: { k: "call", callee: { k: "member", obj: { k: "ident", name: "Object" }, prop: { k: "lit", text: "defineProperty" }, computed: false }, args: [obj, { k: "ident", name: key }, { k: "object", props: [{ key: "value", computed: false, value }, { key: "writable", computed: false, value: { k: "lit", text: "true" } }, { key: "enumerable", computed: false, value: { k: "lit", text: "false" } }, { key: "configurable", computed: false, value: { k: "lit", text: "false" } }] }] },
});
const THIS: Any = { k: "this" };

test("private-fields: folds a private field whose install targets literal `this` (the one safe shape)", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const ctor = {
    k: "func",
    name: null,
    params: [],
    body: [install(THIS, "_e0_0", { k: "ident", name: "undefined" }), { k: "return", arg: THIS }],
  };
  const reader = {
    k: "func",
    name: null,
    params: [],
    body: [{ k: "return", arg: { k: "member", obj: THIS, prop: { k: "ident", name: "_e0_0" }, computed: true } }],
  };
  const cls = {
    k: "class",
    name: "C",
    superClass: null,
    members: [
      { kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: ctor },
      { kind: "method", static: false, computed: false, key: { k: "lit", text: "read" }, value: reader },
    ],
  };
  const before = [{ k: "expr", expr: { k: "assign", target: { k: "ident", name: "_e0_0" }, value: sym("#x") } }, { k: "init", kind: "let", name: "r7", value: cls }];
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, ["#x"]);
  const printed = JSON.stringify(after);
  assert.ok(printed.includes('"kind":"field"') && printed.includes('"text":"#x"'), "expected a #x field member");
  assert.ok(!printed.includes("Symbol"), "the Symbol( declaration should be gone");
});

test("private-fields: refuses when the install targets something other than `this` (a stand-in object, class-recover's own constructor shape)", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const ctor = {
    k: "func",
    name: null,
    params: [],
    body: [install({ k: "ident", name: "r1" }, "_e0_0", { k: "ident", name: "undefined" }), { k: "return", arg: { k: "ident", name: "r1" } }],
  };
  const cls = {
    k: "class",
    name: "C",
    superClass: null,
    members: [{ kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: ctor }],
  };
  const before = [{ k: "expr", expr: { k: "assign", target: { k: "ident", name: "_e0_0" }, value: sym("#x") } }, { k: "init", kind: "let", name: "r7", value: cls }];
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, []);
  assert.equal(after, before);
});

test("private-fields: refuses a private name that escapes its class (stored outside the recognised shapes)", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const ctor = {
    k: "func",
    name: null,
    params: [],
    body: [install(THIS, "_e0_0", { k: "ident", name: "undefined" }), { k: "return", arg: THIS }],
  };
  const leaky = {
    k: "func",
    name: null,
    params: [],
    body: [{ k: "expr", expr: { k: "call", callee: { k: "ident", name: "leak" }, args: [{ k: "ident", name: "_e0_0" }] } }],
  };
  const cls = {
    k: "class",
    name: "C",
    superClass: null,
    members: [
      { kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: ctor },
      { kind: "method", static: false, computed: false, key: { k: "lit", text: "leaky" }, value: leaky },
    ],
  };
  const before = [{ k: "expr", expr: { k: "assign", target: { k: "ident", name: "_e0_0" }, value: sym("#x") } }, { k: "init", kind: "let", name: "r7", value: cls }];
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, []);
  assert.equal(after, before);
});

// ---------------------------------------------------------------------------
// One register hop between `Symbol("#name")` and the env slot the class's own
// members read (agent/pf-symbol-deref, docs/BUGS.md 2026-09-01 row, the
// 2026-09-08 "STILL OPEN (a)" paragraph). hermesc emits the private name's
// creation and its `StoreToEnvironment` as two AST stores whenever the
// register it lands in is read again in the defining frame:
//   `let r5 = Symbol("#x"); _e0_0 = r5;`
// A class member can only ever see `_e0_0`, so the candidate has to be rooted
// at the slot -- rooted at `r5` (what this rung used to do) the constructor's
// install is invisible and the whole class refuses `ctor-no-install`.

const oneHopBefore = (extra: readonly Any[] = [], between: readonly Any[] = []): Any[] => {
  const ctor = {
    k: "func",
    name: null,
    params: [],
    body: [{ k: "init", kind: "let", name: "r4", value: { k: "ident", name: "_e0_0" } }, install(THIS, "r4", { k: "lit", text: "1" }), { k: "return", arg: THIS }],
  };
  const reader = {
    k: "func",
    name: null,
    params: [],
    body: [{ k: "return", arg: { k: "member", obj: THIS, prop: { k: "ident", name: "_e0_0" }, computed: true } }],
  };
  const cls = {
    k: "class",
    name: "C",
    superClass: null,
    members: [
      { kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: ctor },
      { kind: "method", static: false, computed: false, key: { k: "lit", text: "read" }, value: reader },
    ],
  };
  return [
    { k: "init", kind: "let", name: "r5", value: sym("#x") },
    ...between,
    { k: "expr", expr: { k: "assign", target: { k: "ident", name: "_e0_0" }, value: { k: "ident", name: "r5" } } },
    { k: "init", kind: "let", name: "r7", value: cls },
    ...extra,
  ];
};

test("private-fields: follows one register hop into the env slot the class reads (`let r5 = Symbol(\"#x\"); _e0_0 = r5;`)", async () => {
  const { findCandidates, foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const before = oneHopBefore();
  assert.deepEqual(findCandidates(before), [{ envName: "_e0_0", displayName: "#x", regName: "r5" }]);
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, ["#x"]);
  const printed = JSON.stringify(after);
  assert.ok(printed.includes('"kind":"field"') && printed.includes('"text":"#x"'), "expected a #x field member");
  assert.ok(!printed.includes("Symbol"), "the Symbol( creation should be gone");
  assert.ok(!printed.includes('"r5"'), "the register the symbol passed through should be gone");
});

test("private-fields: refuses the hop when the register is rewritten between the Symbol() and the slot store", async () => {
  const { findCandidates, foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const between = [{ k: "expr", expr: { k: "assign", target: { k: "ident", name: "r5" }, value: { k: "lit", text: "0" } } }];
  const before = oneHopBefore([], between);
  // The slot store now copies something else entirely: no hop, the candidate
  // stays rooted at the register, and nothing folds.
  assert.deepEqual(findCandidates(before), [{ envName: "r5", displayName: "#x", regName: null }]);
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, []);
  assert.equal(after, before);
});

test("private-fields: refuses (R-PF1) when the defining frame still reads the symbol after the fold", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  // hermesc inlines a construction of this very class into the defining frame
  // and installs the field there by symbol, on an object that never ran the
  // real constructor -- folding the class's accessors to `this.#x` would make
  // that object's reads throw. Refuse, whichever of the two names it uses.
  for (const name of ["r5", "_e0_0"]) {
    const extra = [{ k: "expr", expr: { k: "call", callee: { k: "ident", name: "leak" }, args: [{ k: "ident", name }] } }];
    const { folded, after } = foldAll(oneHopBefore(extra));
    assert.deepEqual(folded, [], `${name} still read: must refuse`);
    assert.equal(JSON.stringify(after).includes('"kind":"field"'), false, `${name} still read: no field may appear`);
  }
});

for (const version of ["v98", "v99"] as const) {
  test(`private-fields: ${version} fixture 81 folds #x once inline-new rebuilds the inlined new B(7), and stays a running program`, () => {
    const code = decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "81-derived-ctor-private-fields", `${version}.hbc`))), {
      resolveV98Ambiguity: true,
      passes: {},
    }).code;
    // Fixture 81's `new B(7)` is INLINED by hermesc into the same frame that
    // defines the class. While that inlined copy stayed (inline-new refused
    // it R-IN1: B's constructor keeps the dead `Object.getPrototypeOf(<B>)`
    // store ahead of `super(a)`), it installed `#x` by symbol on an object
    // that never ran B's constructor, and R-PF1 had to refuse. Since spec 24
    // section 9.2 (6) (docs/BUGS.md row "E2E tier 1 -- bucket
    // `diff:GetOwnPrivateBySym/GetByVal`", inline-new-3) the copy is rebuilt as
    // `new B(7)`, nothing outside the class names the symbol, and #x folds.
    // The refusal itself stays pinned by fixture 95.
    assert.doesNotMatch(code, /Symbol\("#x"\)/);
    assert.match(code, /#x = 1;/);
    assert.match(code, /= new \w+\(7\);/);
    assert.doesNotMatch(code, /could not decompile/);
  });
}

// ---------------------------------------------------------------------------
// R-PF1 def-use refinement (docs/BUGS.md "E2E tier 1 -- bucket
// `diff:GetOwnPrivateBySym/GetByVal`", spec 24 sections 1.7 / 9.5 item (b)).
// R-PF1 used to count ANY surviving mention of the symbol's register, so a
// register hermesc recycles for unrelated values after the symbol's last read
// (once inline-new has rebuilt the inlined construction that read it) refused
// the fold. Only a read the symbol's own store still reaches is an escape.
// ---------------------------------------------------------------------------
const id = (name: string): Any => ({ k: "ident", name });
const setReg = (name: string, value: Any): Any => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const leak = (name: string): Any => ({ k: "expr", expr: { k: "call", callee: id("leak"), args: [id(name)] } });

test("private-fields R-PF1 def-use: a register reused for an unrelated value after the symbol's last read folds, and stays declared", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const { folded, after } = foldAll(oneHopBefore([setReg("r5", { k: "lit", text: "1" }), leak("r5")]));
  assert.deepEqual(folded, ["#x"]);
  const printed = JSON.stringify(after);
  assert.ok(printed.includes('"kind":"field"'), "expected a #x field member");
  assert.equal(printed.includes('"Symbol"'), false, "the Symbol() creation must be gone");
  assert.ok(printed.includes('{"k":"decl","kind":"let","names":["r5"]}'), "the recycled register must keep a declaration");
});

test("private-fields R-PF1 def-use: refuses every read the symbol's store still reaches", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const cases: Record<string, Any[]> = {
    "read before the reuse": [leak("r5"), setReg("r5", { k: "lit", text: "1" })],
    "reuse only on one path": [{ k: "if", test: id("c"), then: [setReg("r5", { k: "lit", text: "1" })], else: [] }, leak("r5")],
    "the overwrite itself reads the symbol": [setReg("r5", { k: "call", callee: id("f"), args: [id("r5")] }), leak("r5")],
    "stored elsewhere first": [setReg("r9", id("r5")), setReg("r5", { k: "lit", text: "1" }), leak("r9")],
    "env slot read later, even after a slot write": [setReg("_e0_0", { k: "lit", text: "1" }), leak("_e0_0")],
  };
  for (const [what, extra] of Object.entries(cases)) {
    const { folded } = foldAll(oneHopBefore(extra));
    assert.deepEqual(folded, [], `${what}: must refuse`);
  }
});

const fixtureJs = (fixture: string, version: "v98" | "v99", mode: "on" | "none"): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `${version}.hbc`))), {
    resolveV98Ambiguity: true,
    passes: mode === "none" ? { none: true } : {},
  }).code;
const runPrint = async (code: string): Promise<string> => {
  const { runInNewContext } = await import("node:vm");
  const out: string[] = [];
  runInNewContext(code, { print: (...a: unknown[]) => out.push(a.map(String).join(" ")) });
  return out.join("\n") + "\n";
};

for (const version of ["v98", "v99"] as const) {
  for (const [fixture, name] of [["90-inlined-new", "#balance"], ["94-private-field-register-reuse", "#n"]] as const) {
    test(`private-fields R-PF1 def-use: ${fixture} ${version} folds ${name} after inline-new (recycled register is not an escape)`, () => {
      const on = fixtureJs(fixture, version, "on");
      assert.doesNotMatch(on, /Symbol\("#/, `${name} must fold`);
      assert.match(on, new RegExp(`${name}( = \\w+)?;`));
      assert.match(on, new RegExp(`this\\.${name}`));
    });
  }
  test(`private-fields R-PF1 def-use: 95-private-field-inlined-escape ${version} still refuses #open (a foreign install the symbol's store reaches)`, () => {
    const on = fixtureJs("95-private-field-inlined-escape", version, "on");
    assert.match(on, /Symbol\("#open"\)/);
    assert.doesNotMatch(on, /#open = false/);
    assert.doesNotMatch(on, /could not decompile/);
  });
  for (const fixture of ["90-inlined-new", "94-private-field-register-reuse", "95-private-field-inlined-escape"]) {
    const expected = readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, "expected.txt"), "utf8");
    for (const mode of ["none", "on"] as const) {
      test(`private-fields R-PF1 def-use: ${fixture} ${version} --passes=${mode} prints expected.txt`, async () => assert.equal(await runPrint(fixtureJs(fixture, version, mode)), expected));
    }
  }
}

test("private-fields R-PF1 def-use: fixtures 90/94/95 are PASS under T2 at v98 and v99", async () => {
  const { runTier, hbc2jsDecompiler } = await import("../../../src/harness/tiers.ts");
  const { VERDICT } = await import("../../../src/harness/ladder.ts");
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, versions: [98, 99], only: ["90-inlined-new", "94-private-field-register-reuse", "95-private-field-inlined-escape"] });
  assert.equal(report.results.length, 6);
  for (const r of report.results) assert.equal(r.verdict, VERDICT.PASS, `${r.fixture.name}: ${r.oracles.map((o) => `${o.oracle}=${o.verdict} ${o.detail ?? ""}`).join(" ")}`);
});

test("private-fields R-PF1 def-use: a class in a nested list refuses when the frame reads the register OUTSIDE that list", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  // The driver matches every statement list (fixture 93's `L0: { ... }`), but
  // a register is frame-wide: a read after the labelled block still sees the
  // symbol. Before the def-use refinement R-PF1 only counted mentions inside
  // the matched list and folded here.
  const list = oneHopBefore();
  const fnBody = [{ k: "labeled", label: "L0", body: list }, leak("r5")];
  assert.deepEqual(foldAll(list, { fnBody }).folded, []);
  assert.deepEqual(foldAll(list, { fnBody: list }).folded, ["#x"]);
});

// REGRESSION (docs/BUGS.md row "E2E tier 1 -- bucket
// `diff:GetOwnPrivateBySym/GetByVal`", inline-new-3 item): once inline-new
// rebuilt the six R-IN1 constructions on react-navigation, R-PF1 still refused
// them because the symbol's register had held an unrelated value BEFORE the
// `Symbol()` store. A function body runs once per call, so a top-level
// statement ahead of the creation cannot observe it; only a list that may be
// re-entered (a loop body) keeps that conservative rule. Spec 24 section 1.7.
test("private-fields R-PF1 def-use: a register used before the symbol's creation in the function body folds", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const body = [setReg("r5", id("Object")), leak("r5"), ...oneHopBefore()];
  assert.deepEqual(foldAll(body).folded, ["#x"]);
  assert.deepEqual(foldAll(body, { fnBody: body }).folded, ["#x"]);
});

test("private-fields R-PF1 def-use: the same list as a loop body still refuses (the creation may reach the earlier read next iteration)", async () => {
  const { foldAll } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const list = [setReg("r5", id("Object")), leak("r5"), ...oneHopBefore()];
  const fnBody = [{ k: "while", label: null, test: id("c"), body: list }];
  assert.deepEqual(foldAll(list, { fnBody }).folded, []);
});

// REGRESSION (docs/BUGS.md 2026-11-24, whole-file decompile of a performance
// polyfill): a private field whose initialiser hermesc computes through
// constructor registers (`let r3 = ns.EventCounts; r3 = new r3(); install r3`)
// was lifted into the class body as `#e = new r3();` -- `r3` does not exist
// there, so every construction threw `r3 is not a constructor`. Fixture 480
// pins it, plus a private initialiser after a side-effecting public field
// (evaluation order). Before the fix: both `--passes=on` runs threw and the
// `makeOrdered` function was stubbed (E_UNBOUND_IDENT).
for (const version of ["v98", "v99"] as const) {
  const fixture = "480-private-field-ctor-local-init";
  const expected = readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, "expected.txt"), "utf8");
  for (const mode of ["none", "on"] as const) {
    test(`private-fields lift rule: ${fixture} ${version} --passes=${mode} prints expected.txt`, async () => assert.equal(await runPrint(fixtureJs(fixture, version, mode)), expected));
  }
  test(`private-fields lift rule: ${fixture} ${version} keeps a constructor-local initialiser in the constructor`, () => {
    const on = fixtureJs(fixture, version, "on");
    assert.doesNotMatch(on, /could not decompile/);
    assert.doesNotMatch(on, /^\s*#\w+ = /m, "no initialiser may be lifted out of the constructor here");
    assert.match(on, /^\s*#e;$/m);
    assert.match(on, /this\.#e = \w+;/);
    assert.match(on, /this\.#t = \w+;/);
  });
}

test("private-fields lift rule: 480 is PASS under T2 at v98 and v99", async () => {
  const { runTier, hbc2jsDecompiler } = await import("../../../src/harness/tiers.ts");
  const { VERDICT } = await import("../../../src/harness/ladder.ts");
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, versions: [98, 99], only: ["480-private-field-ctor-local-init"] });
  assert.equal(report.results.length, 2);
  for (const r of report.results) assert.equal(r.verdict, VERDICT.PASS, `${r.fixture.name}: ${r.oracles.map((o) => `${o.oracle}=${o.verdict} ${o.detail ?? ""}`).join(" ")}`);
});

test("private-fields lift rule: an install becomes a field initialiser only when closed and first", async () => {
  const { foldInBody } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const lit = (text: string): Any => ({ k: "lit", text });
  const install = (value: Any): Any => ({
    k: "expr",
    expr: {
      k: "call",
      callee: { k: "member", obj: id("Object"), prop: lit("defineProperty"), computed: false },
      args: [{ k: "this" }, id("_e0_0"), { k: "object", props: [["value", value], ["writable", lit("true")], ["enumerable", lit("false")], ["configurable", lit("false")]].map(([key, v]) => ({ key, computed: false, value: v })) }],
    },
  });
  const effect: Any = { k: "expr", expr: { k: "call", callee: id("f"), args: [] } };
  const newOf = (c: Any): Any => ({ k: "new", callee: c, args: [] });
  const outer = { k: "member", obj: id("_e0_1"), prop: lit("C"), computed: false };
  const run = (body: Any[], params: string[] = []): Any => foldInBody(body, "_e0_0", "#x", true, params);
  // Closed and first: lifted, and the consumed store goes with it.
  let out = run([{ k: "init", name: "r3", value: newOf(outer) }, install(id("r3")), effect]);
  assert.equal(out.initExpr.k, "new");
  assert.equal(out.body.length, 1);
  // The same store as a plain assignment is not claimed (its target counts
  // as a second use); lifting would evaluate `new C()` twice. Kept.
  out = run([setReg("r3", newOf(outer)), install(id("r3"))]);
  assert.deepEqual(out.initExpr, id("undefined"));
  out = run([{ k: "init", name: "r3", value: newOf(outer) }, install(id("r3")), effect]);
  assert.equal(out.initExpr.k, "new");
  assert.equal(out.body.length, 1);
  // Reads a constructor register (the BUGS.md shape): kept as `this.#x = r3`.
  out = run([{ k: "init", name: "r3", value: outer }, setReg("r3", newOf(id("r3"))), install(id("r3"))]);
  assert.deepEqual(out.initExpr, id("undefined"));
  assert.equal(out.body.length, 3);
  assert.equal(out.body[2].expr.k, "assign");
  // Reads a parameter: a field initialiser cannot see it.
  out = run([install(id("a1"))], ["a1"]);
  assert.deepEqual(out.initExpr, id("undefined"));
  // Closed, but an effect runs first: lifting would reorder it.
  out = run([effect, setReg("r3", newOf(outer)), install(id("r3"))]);
  assert.deepEqual(out.initExpr, id("undefined"));
  assert.equal(out.body.length, 3);
  // A literal behind only register copies still lifts.
  out = run([setReg("r2", lit("0")), install(lit("1"))]);
  assert.deepEqual(out.initExpr, lit("1"));
  // ...also from inside a labelled block, behind another field's guard.
  const guard: Any = {
    k: "if",
    test: { k: "bin", op: "!==", left: { k: "call", callee: { k: "member", obj: id("Reflect"), prop: lit("getOwnPropertyDescriptor"), computed: false }, args: [{ k: "this" }, id("_e0_9")] }, right: lit("undefined") },
    then: [{ k: "expr", expr: { k: "call", callee: id("__hbc_b_throwTypeError"), args: [lit('"Cannot initialize private field twice."')] } }],
    else: [],
  };
  out = run([guard, { k: "labeled", label: "L0", body: [setReg("r2", lit("0")), install(lit("1")), { k: "break", label: "L0" }] }]);
  assert.deepEqual(out.initExpr, lit("1"));
  assert.doesNotMatch(JSON.stringify(out.body), /defineProperty/, "the nested install is removed with the lift");
  // ...but not from under an `if`.
  out = run([{ k: "if", test: id("c"), then: [install(lit("1"))], else: [] }]);
  assert.deepEqual(out.initExpr, id("undefined"));
});

// ---------------------------------------------------------------------------
// Comma-expression copy of the symbol (spec 24 section 1.7, "comma copies",
// 2026-11-30). hermesc loads the symbol into a register on the one branch
// that reads the field, so the decompiled read is `a ?? (r2 = _e0_0,
// __hbc_privGet(r3, r2))`: the copy is a sequence element, not a statement,
// and `step`'s whole-statement alias rule never saw it -- the name refused as
// an escape. Fixture 680 is that shape. The def-use rule for the copy
// register: every read of it in the expression is a later element of the
// same sequence, it is written nowhere else there, and no read after the
// statement is reachable from the copy.
// ---------------------------------------------------------------------------
for (const version of ["v98", "v99"] as const) {
  test(`private-fields comma copy: 680-private-field-comma-copy ${version} folds #fallback read inside \`??\``, () => {
    const on = fixtureJs("680-private-field-comma-copy", version, "on");
    assert.doesNotMatch(on, /Symbol\("#fallback"\)/, "#fallback must fold");
    assert.doesNotMatch(on, /\(r\w+ = _e\d+_\d+, /, "the comma copy must be gone");
    assert.match(on, /\?\? \w+\.#fallback/);
  });
  const expected = readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "680-private-field-comma-copy", "expected.txt"), "utf8");
  for (const mode of ["none", "on"] as const) {
    test(`private-fields comma copy: 680 ${version} --passes=${mode} prints expected.txt`, async () => assert.equal(await runPrint(fixtureJs("680-private-field-comma-copy", version, mode)), expected));
  }
}

test("private-fields comma copy: def-use for the copy register (folds only when no other read is reachable)", async () => {
  const { foldInBody } = (await import("../../../src/passes/private-fields/match.ts")) as Any;
  const priv = (obj: Any, key: Any): Any => ({ k: "call", callee: id("__hbc_privGet"), args: [obj, key] });
  const seq = (...exprs: Any[]): Any => ({ k: "seq", exprs });
  const read = (reg: string): Any => ({ k: "bin", op: "??", left: id("g"), right: seq(setReg(reg, id("_e0_0")).expr, priv(id("r3"), id(reg))) });
  const ret = (e: Any): Any => ({ k: "return", arg: e });
  const run = (body: Any[]): Any => foldInBody(body, "_e0_0", "#x", false);
  // The fixture-680 shape, alone and with the register recycled afterwards.
  for (const body of [[ret(read("r2"))], [setReg("r9", read("r2")), setReg("r2", id("q")), leak("r2"), ret(id("r9"))]]) {
    const out = run(body);
    assert.notEqual(out, null, "must fold");
    const printed = JSON.stringify(out.body);
    assert.equal(printed.includes('"_e0_0"'), false, "the copy must be gone");
    assert.ok(printed.includes('"text":"#x"'), "the read must become .#x");
  }
  const refuse: Record<string, Any[]> = {
    "register read after the statement": [setReg("r9", read("r2")), leak("r2")],
    "read after the statement on a later path": [setReg("r9", read("r2")), { k: "if", test: id("c"), then: [leak("r2")], else: [] }],
    "read in a loop body that re-enters": [{ k: "while", label: null, test: id("c"), body: [leak("r2"), setReg("r9", read("r2"))] }],
    "read before the copy in the same expression": [ret({ k: "bin", op: "+", left: { k: "call", callee: id("f"), args: [id("r2")] }, right: read("r2") })],
    "a second write in the sequence": [ret(seq(setReg("r2", id("_e0_0")).expr, setReg("r2", id("q")).expr, priv(id("r3"), id("r2"))))],
    "a non-access read in the sequence": [ret(seq(setReg("r2", id("_e0_0")).expr, { k: "call", callee: id("leak"), args: [id("r2")] }))],
  };
  for (const [what, body] of Object.entries(refuse)) assert.equal(run(body), null, `${what}: must refuse`);
});
