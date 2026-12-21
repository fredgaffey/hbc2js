// Findings row 16: when class-recover refuses a class (R-C13 class-name-captures)
// its constructor stays a `classCtor` declaration, and fn-naming's name-only
// class gives it back its `.name` (`var _fnN = {print: class {...}}.print`).
// That rewrite was abandoned ("undoing the rewrite does not reproduce the
// original source") because (a) the checker's undo dropped `classCtor`, and
// (b) `printProgram` printed a classCtor declaration in whatever form the
// previous print's `classCtorDeclSafe` left over. The class then printed as
// `var _fn18 = class {...}` and its `.name` became "_fn18" (fixture 1950's
// trace: `ret print{}` vs `ret _fn18{}`). The verdicts alone hid it, so the
// rendered traces are compared record by record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { decompile } from "../../../src/decompile.ts";
import { runProgram } from "../../../src/harness/runner.ts";
import { renderRecord } from "../../../src/harness/trace.ts";
import { compareTraces } from "../../../src/harness/compare.ts";
import { printProgram, printParseCheckSource } from "../../../src/emit/print.ts";
import { nameOnlyCheck, nameOnlyRewrite } from "../../../src/passes/fn-naming/name-only.ts";
import type { Stmt } from "../../../src/passes/ast.ts";

const CONSTRUCTS = fileURLToPath(new URL("../../fixtures/constructs/", import.meta.url));
const FIXTURES = ["1950-global-read-captured-by-class-name", "1971-objlit-class-name-captured-keeps-name", "1970-objlit-nested-class-ctor-observable", "1500-class-unraised-keeps-class-semantics", "1804-public-field-decl-fn-name", "480-private-field-ctor-local-init"];

test("findings row 16: 1950 / 1971 decompiled traces equal the source's record for record at v98 and v99", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-row16-"));
  try {
    for (const name of FIXTURES) {
      const src = await runProgram(join(CONSTRUCTS, name, "source.js"));
      for (const version of ["v98", "v99"]) {
        const out = join(dir, `${name}-${version}.js`);
        writeFileSync(out, decompile(readFileSync(join(CONSTRUCTS, name, `${version}.hbc`)), { resolveV98Ambiguity: true }).code);
        const got = await runProgram(out);
        const c = compareTraces(src, got);
        assert.equal(c.verdict, "EQUIVALENT", `${name} ${version}: ${c.why}`);
        assert.deepEqual(got.records.filter((r) => r.k !== "meta").map(renderRecord), src.records.filter((r) => r.k !== "meta").map(renderRecord), `${name} ${version}`);
        assert.doesNotMatch(readFileSync(out, "utf8"), /var _fn\d+ = class \{/, `${name} ${version}: a refused class lost its name`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ctorDecl = (name: string): Stmt => ({ k: "func", name, params: [], body: [{ k: "return", arg: { k: "this" } }], classCtor: true }) as Stmt;
const call: Stmt = { k: "expr", expr: { k: "call", callee: { k: "ident", name: "f" }, args: [] } } as Stmt;

test("findings row 16: printProgram prints a classCtor declaration by its own position, not the previous print's", () => {
  // Leaves the module's position flag false: the last statement it prints
  // follows a non-declaration.
  printProgram([call, ctorDecl("_fn1")]);
  assert.match(printProgram([ctorDecl("_fn2")]), /^var _fn2 = class \{/);
  assert.match(printProgram([{ k: "comment", text: "c" } as Stmt, ctorDecl("_fn2")]), /\nvar _fn2 = class \{/);
  assert.match(printProgram([ctorDecl("_fn2")]), /^var _fn2 = class \{/);
  assert.match(printProgram([call, ctorDecl("_fn3")]), /\nfunction _fn3\(\) \{/);
});

test("findings row 16: the parse-check memo never replays a classCtor declaration printed at another position", () => {
  const d = ctorDecl("_fn4");
  assert.match(printParseCheckSource([d]), /var _fn4 = class \{/);
  assert.match(printParseCheckSource([call, d]), /function _fn4\(\) \{/);
  assert.match(printParseCheckSource([d]), /var _fn4 = class \{/);
});

test("findings row 16: name-only accepts a classCtor declaration site and keeps it a class", () => {
  const before: Stmt[] = [ctorDecl("_fn5"), call];
  const sites = [{ from: "_fn5", raw: "print" }];
  const after = nameOnlyRewrite(before, sites);
  assert.match(printProgram(after), /^var _fn5 = \{print: class \{/);
  assert.deepEqual(nameOnlyCheck(before, after, sites), { ok: true });
});

test("findings row 16: a classCtor declaration after name-only `var` declarations still prints as a class (fixture 1970)", () => {
  const nameOnlyVar = nameOnlyRewrite([{ k: "func", name: "_fn6", params: [], body: [] } as Stmt], [{ from: "_fn6", raw: "k" }])[0]!;
  const decl: Stmt = { k: "decl", kind: "let", names: ["r9"] } as Stmt;
  assert.match(printProgram([nameOnlyVar, decl, ctorDecl("X")]), /\nvar X = class \{/);
  // Any other `var` initialiser may run code first: the declaration stays a function.
  const other: Stmt = { k: "init", kind: "var", name: "v", value: { k: "call", callee: { k: "ident", name: "f" }, args: [] } } as Stmt;
  assert.match(printProgram([other, ctorDecl("X")]), /\nfunction X\(\) \{/);
  const twoProps: Stmt = { k: "init", kind: "var", name: "w", value: { k: "member", obj: { k: "object", props: [{ key: "k", computed: false, value: { k: "func", name: null, params: [], body: [] } }, { key: "j", computed: false, value: { k: "call", callee: { k: "ident", name: "f" }, args: [] } }] }, prop: { k: "lit", text: "k" }, computed: false } } as Stmt;
  assert.match(printProgram([twoProps, ctorDecl("X")]), /\nfunction X\(\) \{/);
});

test("findings row 16: only the exact name-only shape counts as running no user code (mutation-check survivors)", () => {
  const fnv = { k: "func", name: null, params: [], body: [] };
  const callF = { k: "call", callee: { k: "ident", name: "f" }, args: [] };
  const v = (obj: unknown, prop: unknown, computed = false): Stmt => ({ k: "init", kind: "var", name: "w", value: { k: "member", obj, prop, computed } }) as Stmt;
  const cases: [string, Stmt][] = [
    ["a property value that is a call", v({ k: "object", props: [{ key: "k", computed: false, value: callF }] }, { k: "lit", text: "k" })],
    ["a read of another key (inherited lookup can hit a getter)", v({ k: "object", props: [{ key: "k", computed: false, value: fnv }] }, { k: "lit", text: "j" })],
    ["a computed key (its ToPropertyKey runs code)", v({ k: "object", props: [{ key: "k", computed: true, value: fnv }] }, { k: "lit", text: "k" })],
    ["a spread property (runs getters)", v({ k: "object", props: [{ k: "spreadProp", arg: callF }] }, { k: "lit", text: "k" })],
  ];
  for (const [what, s] of cases) assert.match(printProgram([s, ctorDecl("X")]), /\nfunction X\(\) \{/, what);
});

// integrate-1218 (fixture 1500 at v98/v99): since fix1090 an anonymous closure
// stored to a var prints `var _fn5 = (0, function () {...})` (the comma keeps
// `.name` ""). That initialiser only creates a closure, so a classCtor
// declaration after it must still print as a class; before this, the root
// `Anon` printed as `function Anon()`: callable without `new`, writable `prototype`.
test("integrate-1218: a classCtor declaration after `var x = (0, function () {})` still prints as a class (fixture 1500)", () => {
  const fnv = { k: "func", name: null, params: [], body: [] };
  const zeroFn: Stmt = { k: "init", kind: "var", name: "_fn5", value: { k: "seq", exprs: [{ k: "lit", text: "0" }, fnv] } } as Stmt;
  assert.match(printProgram([zeroFn, ctorDecl("X")]), /\nvar X = class \{/);
  // Only that exact shape: another first element, a non-function second one, or more elements may run code.
  const callF = { k: "call", callee: { k: "ident", name: "f" }, args: [] };
  const cases: [string, unknown][] = [
    ["a call before the function", { k: "seq", exprs: [callF, fnv] }],
    ["a call after the 0", { k: "seq", exprs: [{ k: "lit", text: "0" }, callF] }],
    ["three elements", { k: "seq", exprs: [{ k: "lit", text: "0" }, callF, fnv] }],
  ];
  for (const [what, value] of cases) {
    const s = { k: "init", kind: "var", name: "w", value } as Stmt;
    assert.match(printProgram([s, ctorDecl("X")]), /\nfunction X\(\) \{/, what);
  }
});

test("integrate-1218: fixture 1500's root class Anon never prints as a plain function at v98 and v99", () => {
  for (const v of [98, 99]) {
    const dir = join(CONSTRUCTS, "1500-class-unraised-keeps-class-semantics");
    const out = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { moduleName: "1500", resolveV98Ambiguity: true }).code;
    assert.doesNotMatch(out, /\n\s*function Anon\(\)/, `v${v}: Anon printed as a plain function`);
  }
});
