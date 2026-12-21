// NamedEvaluation with a non-identifier key (fixture 1975): `{ "a-b": class {} }`
// gives the class `.name` "a-b". class-recover cannot print `class a-b {}`, so it
// used to leave the name null and the printer wrote the nameless
// `(0, class {...})`, whose `.name` is "" (trace: `"a-b"` vs `""`). The class
// keeps the Hermes name as `nameAs` and prints in fn-naming's name-only form,
// `{ "a-b": class {...} }["a-b"]`. Rendered traces compared record by record.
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

const CONSTRUCTS = fileURLToPath(new URL("../../fixtures/constructs/", import.meta.url));
const FIXTURES = ["1975-class-name-non-identifier-key"];

test("NamedEvaluation non-identifier key: 1975 decompiled traces equal the source's record for record at v98 and v99", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-nonident-"));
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
        assert.match(readFileSync(out, "utf8"), /\{"a-b": class \{/, `${name} ${version}: the "a-b" class is not in name-only form`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { printProgram } from "../../../src/emit/print.ts";
import { nameAsOk } from "../../../src/passes/class-recover/match.ts";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";

test("nameAsOk: only a non-empty, non-identifier, source-visible, non-__proto__ name", () => {
  for (const raw of ["a-b", "7", "x y", "1e3", "été", "a\"b", "?"]) assert.equal(nameAsOk(raw), raw !== "?", raw);
  for (const raw of ["", "abc", "$x", "_y1", "?anon_0_f", "__proto__"]) assert.equal(nameAsOk(raw), false, raw);
});

const cls = (name: string | null, nameAs?: string): Expr => ({ k: "class", name, superClass: null, members: [], ...(nameAs !== undefined ? { nameAs } : {}) }) as Expr;
const assignStmt = (value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: "r0" }, value } }) as Stmt;

test("printer: a nameless class with nameAs prints in name-only form; a named one or one without nameAs does not", () => {
  assert.equal(printProgram([assignStmt(cls(null, "a-b"))]).trim(), `r0 = {"a-b": class {}}["a-b"];`);
  assert.equal(printProgram([assignStmt(cls(null))]).trim(), `r0 = (0, class {});`);
  assert.equal(printProgram([assignStmt(cls("A", "a-b"))]).trim(), `r0 = class A {};`);
  assert.equal(printProgram([assignStmt(cls(null, "a\"bé"))]).trim(), `r0 = {"a\\"b\\u00e9": class {}}["a\\"b\\u00e9"];`);
  assert.equal(printProgram([{ k: "expr", expr: cls(null, "x y") } as Stmt]).trim(), `({"x y": class {}}["x y"]);`);
  assert.equal(printProgram([{ k: "init", kind: "var", name: "v", value: cls(null, "7") } as Stmt]).trim(), `var v = {"7": class {}}["7"];`);
});
