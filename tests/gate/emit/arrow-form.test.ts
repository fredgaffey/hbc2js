// Arrows-as-arrows, landing 1 checker (design arrows-as-arrows.md section 5,
// burn 2026-12-14 arrows-1214). For every construct fixture whose source has
// an arrow or a shorthand method, at every compiled version:
//   1. every function printed as an arrow satisfies A1-A6 (`arrowEligible`);
//   2. no printed arrow body reads its own `this`/`arguments`/`new.target`/
//      `super` (re-parsed with the TypeScript parser, nested non-arrow
//      functions and classes excluded);
//   3. every A1-A6 function printed as `function` instead is accounted for
//      by a `W_ARROW_DEMOTED` diagnostic.
// Fixture 1870's VM-vs-decompile equivalence (`new f()` must throw) is the
// end-to-end regression; it runs in the harness equivalence sweep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { repoRoot } from "../../support/paths.ts";
import { decompile, prepareModule } from "../../../src/decompile.ts";
import { arrowEligible } from "../../../src/emit/arrow-form.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const SHORTHAND = /^\s*[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/m;

function fixtures(): string[] {
  return readdirSync(CONSTRUCTS)
    .filter((d) => existsSync(join(CONSTRUCTS, d, "source.js")))
    .filter((d) => {
      const src = readFileSync(join(CONSTRUCTS, d, "source.js"), "utf8");
      return src.includes("=>") || SHORTHAND.test(src);
    })
    .sort();
}

interface Printed {
  readonly arrows: Map<number, string[]>; // fn index -> own-frame violations
  readonly functions: Set<number>;
}

/** fn index of a printed function: its body's `// fn#N` provenance comment. */
function fnIndexOf(text: string): number | undefined {
  const m = /^[^\n]*\n\s*\/\/ fn#(\d+) /.exec(text);
  return m === null ? undefined : Number(m[1]);
}

function scanPrinted(code: string): Printed {
  const sf = ts.createSourceFile("out.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const arrows = new Map<number, string[]>();
  const functions = new Set<number>();
  const ownFrame = (body: ts.Node): string[] => {
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isClassLike(n) || ts.isAccessor(n) || ts.isConstructorDeclaration(n)) return;
      if (n.kind === ts.SyntaxKind.ThisKeyword) out.push("this");
      else if (n.kind === ts.SyntaxKind.SuperKeyword) out.push("super");
      else if (ts.isMetaProperty(n)) out.push("new.target");
      else if (ts.isIdentifier(n) && n.text === "arguments") out.push("arguments");
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(body, visit);
    return out;
  };
  const walk = (n: ts.Node): void => {
    if (ts.isArrowFunction(n)) {
      const i = fnIndexOf(n.getText(sf));
      if (i !== undefined) arrows.set(i, ownFrame(n));
    } else if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) {
      const i = fnIndexOf(n.getText(sf));
      if (i !== undefined) functions.add(i);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return { arrows, functions };
}

test("arrow-form: printed arrows are exactly the A1-A6 functions not demoted, with no own-frame reads", () => {
  const problems: string[] = [];
  let arrowsSeen = 0;
  let checked = 0;
  for (const fx of fixtures()) {
    for (const f of readdirSync(join(CONSTRUCTS, fx)).filter((x) => /^v\d+\.hbc$/.test(x)).sort()) {
      const bytes = new Uint8Array(readFileSync(join(CONSTRUCTS, fx, f)));
      const { analysis } = prepareModule(bytes, { resolveV98Ambiguity: true });
      const r = decompile(bytes, { resolveV98Ambiguity: true, moduleName: fx });
      const printed = scanPrinted(r.code);
      const demotions = r.diagnostics.filter((d) => d.code === "W_ARROW_DEMOTED").length;
      checked++;
      let unexplained = 0;
      for (const [i, own] of printed.arrows) {
        arrowsSeen++;
        if (!arrowEligible(analysis, analysis.decoded(i))) problems.push(`${fx}/${f}: fn#${i} printed as an arrow but fails A1-A6`);
        if (own.length > 0) problems.push(`${fx}/${f}: fn#${i} arrow reads its own ${own.join(", ")}`);
      }
      for (const i of printed.functions) {
        if (printed.arrows.has(i)) continue;
        if (i < analysis.module.functions.length && arrowEligible(analysis, analysis.decoded(i))) unexplained++;
      }
      if (unexplained > demotions) problems.push(`${fx}/${f}: ${unexplained} A1-A6 function(s) printed as function, only ${demotions} W_ARROW_DEMOTED`);
    }
  }
  assert.ok(checked > 50, `only ${checked} fixture builds checked`);
  assert.ok(arrowsSeen > 100, `only ${arrowsSeen} printed arrows seen`);
  assert.deepEqual(problems, []);
});

test("arrow-form: 1870 prints the arrows as arrows at every version, shorthand methods only where hermesc made them non-constructible", () => {
  const dir = join(CONSTRUCTS, "1870-arrow-not-constructible");
  for (const v of ["v84", "v94", "v96", "v98", "v99"]) {
    const code = decompile(new Uint8Array(readFileSync(join(dir, `${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    assert.match(code, /const f = \(\) => \{/, `${v}: f`);
    assert.match(code, /const g = \(a1, a2\) => \{/, `${v}: g`);
    assert.match(code, /function plain\(a1\)/, `${v}: plain stays a function`);
    // prohibitInvoke on `{ m() {} }` is "none" before v98 (HBC-FORMAT 3.3a).
    if (v === "v98" || v === "v99") assert.match(code, /const m = \(\) => \{/, `${v}: m`);
    else assert.match(code, /function m\(\)/, `${v}: m`);
  }
});
