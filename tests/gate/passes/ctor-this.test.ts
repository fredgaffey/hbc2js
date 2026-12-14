// ACCEPTANCE: rung `ctor-this` (stage B, readability row R12) --
// docs/specs/passes/26-ctor-this.md.
//
// Hermes gives a base-class constructor its own receiver: `GetNewTarget` +
// `GetById "prototype"` + `NewObjectWithParent`, kept in a register and
// returned. That register IS what the language binds to `this` on entry to a
// base [[Construct]], so the rung deletes the allocation and substitutes
// `this`. The reason it matters beyond readability is `private-fields`: a
// native `#name` can only brand the object the class's own [[Construct]]
// created, so nothing folded while the constructor addressed a stand-in
// (docs/BUGS.md 2026-09-01 "class private fields", reopened 2026-09-05).
//
// Rung-owned properties only (CLAUDE.md testing rules / CONSOLIDATION section
// B item 7): no whole-output string comparison against a shared fixture. The
// end-to-end proof that the substitution is behaviour-preserving is T2
// (tests/gate/decompile/equivalence.test.ts) at v99, not this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";
import { foldAll, foldCtorBody } from "../../../src/passes/ctor-this/match.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const js = (fixture: string, version: "v98" | "v99", mode: "on" | "none" | "no-pf" = "on"): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `${version}.hbc`))), {
    resolveV98Ambiguity: true,
    passes: mode === "none" ? { none: true } : mode === "no-pf" ? { skip: ["public-fields"] } : {},
  }).code;

/** The text of the first `constructor(...) { ... }` in a decompiled module,
 *  so a rung assertion can be about the constructor rather than about the
 *  whole shared fixture's output (CONSOLIDATION section B item 7). */
const ctorBody = (code: string): string => {
  const i = code.indexOf("constructor(");
  assert.notEqual(i, -1, "no constructor in the decompiled output");
  const j = code.indexOf("\n  }\n", i);
  assert.notEqual(j, -1, "constructor body is not delimited as expected");
  return code.slice(i, j);
};

/** Every fixture whose class-recover output is a BASE class with the
 *  `NewObjectWithParent` stand-in. 32-class-basic and 76-class-fields-private
 *  are deliberately absent: their constructors use the SEEDED
 *  `{__proto__: new.target.prototype, ...}` allocation, which folds to
 *  `Object.defineProperties(this, Object.getOwnPropertyDescriptors({...}))`
 *  instead (asserted below). */
const BASE_FIXTURES = ["34-class-static-members", "35-class-private-fields", "36-class-getters-setters"] as const;

for (const fixture of BASE_FIXTURES) {
  for (const version of ["v98", "v99"] as const) {
    test(`ctor-this: ${fixture} ${version} -- the recovered base-class constructor allocates no stand-in`, () => {
      const on = js(fixture, version);
      assert.doesNotMatch(on, /new\.target\.prototype/);
      assert.doesNotMatch(on, /Object\.create\(/);
      assert.match(on, /\bclass \w+ \{/);
      // ...and `--passes=none` still shows the untouched lowering (PL-05).
      // The baseline has not run `expr-rebuild` either, so the member read
      // is still its own statement: `rN = new.target; rN = rN.prototype;`.
      const none = js(fixture, version, "none");
      assert.match(none, /new\.target/);
      assert.match(none, /Object\.create\(/);
    });
  }
}

// The seeded allocation (`{__proto__: new.target.prototype, ...}`, the
// public-field-initialiser form; `Object.assign(Object.create(...), {...})`
// until hunt9-1214) was refusal R-CT2 in the rung's
// first landing -- "foldable in principle; not measured, so not folded", spec
// 26 section 6. It is measured now (docs/BUGS.md 2026-09-01 "class private
// fields": 21 of react-navigation's 448 recovered class constructors, 9 of
// them with a private name in scope), so the rung folds it: the object
// `Object.assign` seeds IS the object base [[Construct]] bound to `this`, so
// the statement becomes `Object.defineProperties(this,
// Object.getOwnPropertyDescriptors({...}))` -- defines, as the VM's are.
for (const fixture of ["32-class-basic", "76-class-fields-private"] as const) {
  for (const version of ["v98", "v99"] as const) {
    test(`ctor-this: ${fixture} ${version} -- the seeded allocation folds onto the real \`this\``, () => {
      // Scoped to the constructor: the module body of both fixtures also
      // contains an INLINED `new C(...)` call site, whose own
      // `{__proto__: C.prototype, ...}` is catalogue row
      // 20a's lowering of `new` and no business of this rung's.
      // `skip: ["public-fields"]`: that rung (spec 24 section 13) turns this
      // statement into field declarations; this test is about ctor-this alone.
      const on = ctorBody(js(fixture, version, "no-pf"));
      assert.doesNotMatch(on, /new\.target/);
      assert.doesNotMatch(on, /Object\.create\(/);
      assert.match(on, /Object\.defineProperties\(this, Object\.getOwnPropertyDescriptors\(\{/);
      assert.doesNotMatch(on, /Object\.assign\(/);
      // ...and `--passes=none` still shows the untouched seeded lowering
      // (whole output: without `class-recover` there is no `constructor(`
      // to scope to -- the constructor is still a plain function there).
      const none = js(fixture, version, "none");
      assert.match(none, /\{__proto__: /);
      assert.match(none, /new\.target/);
    });
  }
}

test("ctor-this: 76-class-fields-private keeps the documented private-field residue", () => {
  // The seeded fold is not enough for `private-fields` here: the `#name`
  // symbols live in module environment slots and the accessors copy them into
  // a register first. Neither is a shape that rung recognises, so the accesses
  // stay helper calls -- pinned so the day it changes is a deliberate one.
  // privwm-1213: a private name is a WeakMap (`__hbc_privName`) and the
  // install `__hbc_privAdd(this, ...)`; was a Symbol and a defineProperty.
  for (const version of ["v98", "v99"] as const) {
    const on = js("76-class-fields-private", version);
    assert.match(on, /__hbc_privAdd\(this, \w+, /);
    assert.match(on, /__hbc_privName\("#reading"\)/);
    assert.doesNotMatch(on, /this\.#reading/);
  }
});

test("ctor-this: a seeded allocation whose seed is not an object literal is still refused (R-CT2)", () => {
  // A spread (or a second, own "__proto__" key) is not a plain seed.
  const seeded: Any = { k: "object", props: [{ key: "__proto__", computed: false, value: NEW_TARGET_PROTO }, { k: "spread", arg: { k: "ident", name: "src" } }] };
  const cls = classWith([{ k: "init", kind: "let", name: "r1", value: seeded }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT2");
});

test("ctor-this: folds the seeded allocation into `Object.defineProperties(this, Object.getOwnPropertyDescriptors(...))`", () => {
  const xProp: Any = { key: "x", computed: false, value: { k: "lit", text: "0" } };
  const alloc: Any = { k: "object", props: [{ key: "__proto__", computed: false, value: NEW_TARGET_PROTO }, xProp] };
  const cls = classWith([{ k: "init", kind: "let", name: "r1", value: alloc }, { k: "expr", expr: { k: "assign", target: { k: "member", obj: { k: "ident", name: "r1" }, prop: { k: "lit", text: "y" }, computed: false }, value: { k: "lit", text: "1" } } }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const before: Any[] = [{ k: "init", kind: "let", name: "r7", value: cls }];
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, ["C"]);
  const body = ctorOf((after[0] as Any).value);
  assert.equal(body.length, 2, "the seeding call and the property store survive");
  assert.equal(body[0].k, "expr");
  assert.equal(body[0].expr.callee.prop.text, "defineProperties");
  assert.equal(body[0].expr.args[0].k, "this");
  assert.equal(body[0].expr.args[1].callee.prop.text, "getOwnPropertyDescriptors");
  assert.deepEqual(body[0].expr.args[1].args[0], { k: "object", props: [xProp] });
  assert.equal(body[1].expr.target.obj.k, "this");
  // PL-08: a second run is a no-op.
  assert.deepEqual(foldAll(after).folded, []);
});

// Review of public-fields-1214 (ctor-this follow-up, design 1.10): the seeded
// fold prints a global `Object.defineProperties(...)`; where the site binds
// `Object` itself (a declaration, parameter or assignment target anywhere in
// the function) that call would reach the local instead. Refused (R-CT6), the
// seeded allocation stays as emitted.
test("ctor-this R-CT6: no seeded fold where the site binds the name `Object`", () => {
  const xProp: Any = { key: "x", computed: false, value: { k: "lit", text: "0" } };
  const alloc: Any = { k: "object", props: [{ key: "__proto__", computed: false, value: NEW_TARGET_PROTO }, xProp] };
  const cls = classWith([{ k: "init", kind: "let", name: "r1", value: alloc }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const shadow: Any = { k: "func", name: "Object", params: [], body: [] };
  const refusals: string[] = [];
  const before: Any[] = [shadow, { k: "init", kind: "let", name: "r7", value: cls }];
  assert.deepEqual(foldAll(before, (_c, r) => refusals.push(r.code)).folded, []);
  assert.deepEqual(refusals, ["R-CT6"]);
  const param: Any[] = [{ k: "init", kind: "let", name: "r7", value: cls }];
  assert.deepEqual(foldAll(param, undefined, { boundNames: ["Object"] }).folded, []);
  assert.deepEqual(foldAll(param).folded, ["C"]);
});

test("ctor-this: 33-class-inheritance-super's derived constructor is untouched (refusal R-CT1)", () => {
  for (const version of ["v98", "v99"] as const) {
    const on = js("33-class-inheritance-super", version);
    // The derived class still takes its receiver from the super call.
    assert.match(on, /class \w+ extends /);
    assert.match(on, /Reflect\.construct\(/);
  }
});

// --- hand-built shapes: one positive, three refusals, one fixed point -------

const NEW_TARGET_PROTO: Any = { k: "member", obj: { k: "lit", text: "new.target" }, prop: { k: "lit", text: "prototype" }, computed: false };
const allocation = (reg: string): Any => ({
  k: "call",
  callee: { k: "member", obj: { k: "ident", name: "Object" }, prop: { k: "lit", text: "create" }, computed: false },
  args: [
    {
      k: "cond",
      test: { k: "bin", op: "===", left: { k: "ident", name: reg }, right: { k: "lit", text: "null" } },
      then: { k: "lit", text: "null" },
      else: {
        k: "cond",
        // `typeof r === "object" || typeof r === "function"` (fnparent-1214).
        test: {
          k: "logical",
          op: "||",
          left: { k: "bin", op: "===", left: { k: "unary", op: "typeof ", arg: { k: "ident", name: reg } }, right: { k: "lit", text: '"object"' } },
          right: { k: "bin", op: "===", left: { k: "unary", op: "typeof ", arg: { k: "ident", name: reg } }, right: { k: "lit", text: '"function"' } },
        },
        then: { k: "ident", name: reg },
        else: { k: "member", obj: { k: "ident", name: "Object" }, prop: { k: "lit", text: "prototype" }, computed: false },
      },
    },
  ],
});
const standIn = (reg: string): Any[] => [
  { k: "init", kind: "let", name: reg, value: NEW_TARGET_PROTO },
  { k: "expr", expr: { k: "assign", target: { k: "ident", name: reg }, value: allocation(reg) } },
];
const classWith = (body: Any[], superClass: Any = null): Any => ({
  k: "class",
  name: "C",
  superClass,
  members: [{ kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: { k: "func", name: null, params: [], body } }],
});
const ctorOf = (cls: Any): Any[] => cls.members[0].value.body;

test("ctor-this: folds the stand-in and drops the trailing `return this`", () => {
  const cls = classWith([...standIn("r1"), { k: "expr", expr: { k: "assign", target: { k: "member", obj: { k: "ident", name: "r1" }, prop: { k: "lit", text: "x" }, computed: false }, value: { k: "lit", text: "1" } } }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const before: Any[] = [{ k: "init", kind: "let", name: "r7", value: cls }];
  const { folded, after } = foldAll(before);
  assert.deepEqual(folded, ["C"]);
  const body = ctorOf((after[0] as Any).value);
  assert.equal(body.length, 1, "only the property store survives");
  assert.equal(body[0].expr.target.obj.k, "this");
  // PL-08: a second run is a no-op.
  assert.deepEqual(foldAll(after).folded, []);
});

test("ctor-this: refuses a derived class (R-CT1)", () => {
  const cls = classWith([...standIn("r1"), { k: "return", arg: { k: "ident", name: "r1" } }], { k: "ident", name: "Base" });
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT1");
});

test("ctor-this: refuses a constructor that never returns the stand-in (R-CT4)", () => {
  const cls = classWith([...standIn("r1"), { k: "expr", expr: { k: "call", callee: { k: "ident", name: "sink" }, args: [{ k: "ident", name: "r1" }] } }]);
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT4");
  assert.deepEqual(foldAll([{ k: "init", kind: "let", name: "r7", value: cls } as Any]).folded, []);
});

test("ctor-this: refuses a constructor that returns something else on one path (R-CT4)", () => {
  const cls = classWith([...standIn("r1"), { k: "if", test: { k: "ident", name: "a1" }, then: [{ k: "return", arg: { k: "lit", text: "null" } }], else: [] }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT4");
});

test("ctor-this: refuses a stand-in register that is written again (R-CT3)", () => {
  const cls = classWith([...standIn("r1"), { k: "expr", expr: { k: "assign", target: { k: "ident", name: "r1" }, value: { k: "ident", name: "other" } } }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT3");
});

test("ctor-this: refuses when the stand-in name also occurs inside a nested closure (R-CT5)", () => {
  const closure: Any = { k: "func", name: null, params: [], body: [{ k: "return", arg: { k: "ident", name: "r1" } }] };
  const cls = classWith([...standIn("r1"), { k: "expr", expr: { k: "call", callee: { k: "ident", name: "sink" }, args: [closure] } }, { k: "return", arg: { k: "ident", name: "r1" } }]);
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT5");
});

test("ctor-this: refuses a stand-in holder that is not declared in the constructor body (R-CT0)", () => {
  const cls = classWith([
    { k: "expr", expr: { k: "assign", target: { k: "ident", name: "outer" }, value: NEW_TARGET_PROTO } },
    { k: "expr", expr: { k: "assign", target: { k: "ident", name: "outer" }, value: allocation("outer") } },
    { k: "return", arg: { k: "ident", name: "outer" } },
  ]);
  const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
  assert.equal(outcome.code, "R-CT0");
});

test("ctor-this (fix-jsx-read-order regression): folds the SEEDED-SPLIT allocation `rP = new.target.prototype; rO = {__proto__: rP, ...}`", () => {
  // R1a no longer folds the prototype read into the call (it would move it
  // after the `Object`/`.assign`/`.create` reads; the seeded form is a
  // `{__proto__: rP, ...}` literal since hunt9-1214), so v98/v99 seeded
  // constructors reach this rung in two statements; same allocation.
  const seeded = (p: string, x: Any): Any => ({ k: "object", props: [{ key: "__proto__", computed: false, value: { k: "ident", name: p } }, { key: "x", computed: false, value: x }] });
  for (const [p, o] of [["r2", "r2"], ["r1", "r2"]] as const) {
    const cls = classWith([
      { k: "init", kind: "let", name: p, value: NEW_TARGET_PROTO },
      p === o ? { k: "expr", expr: { k: "assign", target: { k: "ident", name: o }, value: seeded(p, { k: "lit", text: "0" }) } } : { k: "init", kind: "let", name: o, value: seeded(p, { k: "lit", text: "0" }) },
      { k: "return", arg: { k: "ident", name: o } },
    ] as Any);
    const outcome = foldCtorBody(cls, ctorOf(cls)) as Any;
    assert.ok(!("code" in outcome), `${p}/${o}: expected a fold, got ${JSON.stringify(outcome)}`);
    const body = outcome.body.filter((s: Any) => s.k !== "comment" && s.k !== "directive");
    assert.equal(body.length, 1);
    assert.equal(body[0].expr.callee.prop.text, "defineProperties");
    assert.equal(body[0].expr.args[0].k, "this");
    // A seed that reads the prototype register is refused, as in the one-statement form.
    const bad = classWith([
      { k: "init", kind: "let", name: "r1", value: NEW_TARGET_PROTO },
      { k: "init", kind: "let", name: "r2", value: seeded("r1", { k: "ident", name: "r1" }) },
      { k: "return", arg: { k: "ident", name: "r2" } },
    ] as Any);
    assert.equal((foldCtorBody(bad, ctorOf(bad)) as Any).code, "R-CT2");
  }
});

// hunt9-1214 (constructs/1045): the seeded allocation DEFINES the field keys
// on the receiver, as the VM's NewObjectWithBufferAndParent does. The old
// `Object.assign(this, {...})` fold (and the raw `Object.assign(Object.create(
// new.target.prototype), {...})` lowering) was a [[Set]] per key: it ran an
// inherited setter of the same name and threw on a getter-only accessor, and
// the raw form threw on a primitive `new.target.prototype`.
for (const version of ["v98", "v99"] as const) {
  test(`ctor-this (hunt9-1214): 1045-class-field-seed-define ${version} -- seeded fields are defines, output matches the VM`, async () => {
    const { runInNewContext } = await import("node:vm");
    const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1045-class-field-seed-define");
    const expected = readFileSync(join(dir, "expected.txt"), "utf8");
    for (const mode of ["on", "none"] as const) {
      const lines: string[] = [];
      const print = (...a: unknown[]): void => { lines.push(a.map(String).join(" ")); };
      runInNewContext(js("1045-class-field-seed-define", version, mode), { print });
      assert.equal(lines.join("\n") + "\n", expected, `--passes=${mode}`);
    }
    assert.doesNotMatch(ctorBody(js("1045-class-field-seed-define", version)), /Object\.assign\(/);
  });
}
