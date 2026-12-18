// X0 (design split-ast-match-lower, section 2): module layer ranks for the
// ast / destructure / lower families, a pinned import-cycle count over all of
// src/, and the pinned export list of the src/passes/ast.ts facade (SA0).
// Runtime edges only: `import type` / `export type` are skipped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { repoRoot } from "../../support/paths.ts";

/** Runtime relative imports/re-exports of source text, as specifiers. */
export const runtimeSpecifiers = (text: string): string[] => {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:\b(import|export)\s+(type\s+)?[^;"]*?from|\bimport)\s*\(?\s*"(\.{1,2}\/[^"]+\.ts)"/g)) {
    if (m[2] !== undefined) continue;
    out.push(m[3]!);
  }
  return out;
};

const walkTs = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkTs(p, out);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
};

/** Edges of every src/**\/*.ts file, as repo-relative paths. */
const graph = (root: string, overrides: ReadonlyMap<string, string> = new Map()): Map<string, string[]> => {
  const g = new Map<string, string[]>();
  for (const abs of walkTs(join(root, "src"))) {
    const rel = relative(root, abs);
    const text = overrides.get(rel) ?? readFileSync(abs, "utf8");
    g.set(rel, [...new Set(runtimeSpecifiers(text).map((s) => relative(root, resolve(dirname(abs), s))))].sort());
  }
  return g;
};

// ---- layers ---------------------------------------------------------------
// Today's files carry the rank of the highest-ranked content they hold; the
// split slices move content down into the target-layout modules (design 2).
type Family = { readonly name: string; readonly files: (rel: string) => boolean; readonly rank: Readonly<Record<string, number>> };
const FAMILIES: readonly Family[] = [
  {
    name: "ast",
    files: (r) => /^src\/passes\/(ast(-[^/]+)?|liveness|scoped-check|driver)\.ts$/.test(r),
    rank: {
      "src/passes/ast-children.ts": 0,
      // A5 (astwalk-split-1215): walk/mapExpr/mapStmts/mapPattern only
      "src/passes/ast-walk.ts": 1,
      "src/passes/ast-sites.ts": 2,
      "src/passes/ast-uses.ts": 3,
      "src/passes/ast-defuse.ts": 4,
      "src/passes/liveness.ts": 5,
      "src/passes/ast-guard.ts": 5,
      "src/passes/ast-names.ts": 5,
      "src/passes/ast-effects.ts": 5,
      "src/passes/ast-provenance.ts": 5,
      "src/passes/ast-frame.ts": 5,
      // public-fields-1214: the seeded-define / closed-initialiser helpers
      "src/passes/ast-ctor.ts": 5,
      "src/passes/ast-expr-check.ts": 6,
      "src/passes/ast-dead-store.ts": 6,
      "src/passes/scoped-check.ts": 7,
      "src/passes/driver.ts": 8,
      // stage-B driver (design 3a puts it in driver.ts; it moved to its own
      // file in A4 because driver.ts already binds `Stmt` to the stage-A IR)
      "src/passes/ast-driver.ts": 8,
      "src/passes/ast.ts": 9,
    },
  },
  {
    name: "destructure",
    files: (r) => r.startsWith("src/passes/destructure/"),
    rank: {
      "src/passes/destructure/sites.ts": 0,
      "src/passes/destructure/shapes.ts": 1,
      "src/passes/destructure/array-tail.ts": 2,
      "src/passes/destructure/array-stages.ts": 3,
      "src/passes/destructure/object.ts": 4,
      "src/passes/destructure/array-elements.ts": 4,
      "src/passes/destructure/array-flow.ts": 4,
      "src/passes/destructure/array-rest.ts": 5,
      "src/passes/destructure/array-try.ts": 6,
      "src/passes/destructure/array.ts": 7,
      // the driver (match, buildPattern, rewriteList) plus re-exports
      "src/passes/destructure/match.ts": 8,
      "src/passes/destructure/rewrite.ts": 9,
      "src/passes/destructure/check.ts": 9,
      "src/passes/destructure/index.ts": 10,
    },
  },
  {
    name: "lower",
    files: (r) => /^src\/emit\/lower(-[^/]+)?\.ts$/.test(r),
    rank: {
      "src/emit/lower-core.ts": 0,
      "src/emit/lower-regs.ts": 1,
      "src/emit/lower-plan.ts": 2,
      "src/emit/lower-values.ts": 3,
      "src/emit/lower-props.ts": 3,
      "src/emit/lower-objects.ts": 3,
      "src/emit/lower-env.ts": 3,
      "src/emit/lower-closures.ts": 3,
      "src/emit/lower-calls.ts": 3,
      "src/emit/lower-iteration.ts": 3,
      "src/emit/lower-control.ts": 3,
      "src/emit/lower.ts": 4,
    },
  },
];

/** Known upward / same-rank edges (may only shrink). */
const LAYER_ALLOW = new Set<string>([]);

const layerProblems = (g: Map<string, string[]>): { unranked: string[]; upward: string[] } => {
  const unranked: string[] = [];
  const upward: string[] = [];
  for (const fam of FAMILIES) {
    for (const [file, deps] of g) {
      if (!fam.files(file)) continue;
      const r = fam.rank[file];
      if (r === undefined) {
        unranked.push(`${file} (${fam.name} family: declare its rank in LAYERS)`);
        continue;
      }
      for (const d of deps) {
        if (!fam.files(d)) continue;
        const dr = fam.rank[d];
        if (dr === undefined) continue;
        if (dr >= r) upward.push(`${file} -> ${d}`);
      }
    }
  }
  return { unranked, upward };
};

test("module layers: every ast/destructure/lower module is ranked and imports only lower ranks", () => {
  const { unranked, upward } = layerProblems(graph(repoRoot()));
  assert.deepEqual(unranked, [], "unranked modules in a split family");
  const bad = upward.filter((e) => !LAYER_ALLOW.has(e));
  assert.deepEqual(bad, [], "module imports a same-or-higher rank module (move the shared helper down)");
  for (const e of LAYER_ALLOW) assert.ok(upward.includes(e), `${e} is no longer an upward edge: delete it from LAYER_ALLOW (the list only shrinks)`);
});

test("module layers: vacuity, an unranked file and an upward import are flagged", () => {
  const root = repoRoot();
  const up = layerProblems(graph(root, new Map([["src/passes/ast-walk.ts", readFileSync(join(root, "src/passes/ast-walk.ts"), "utf8") + '\nimport "./ast.ts";\n']])));
  assert.ok(up.upward.includes("src/passes/ast-walk.ts -> src/passes/ast.ts"));
  const g = graph(root);
  g.set("src/emit/lower-newthing.ts", []);
  assert.ok(layerProblems(g).unranked.some((u) => u.startsWith("src/emit/lower-newthing.ts")));
  assert.deepEqual([...runtimeSpecifiers('import type { A } from "./a.ts";\nexport type { B } from "./b.ts";\nimport { c } from "./c.ts";\nexport { d } from "./d.ts";')], ["./c.ts", "./d.ts"]);
});

// ---- import cycles --------------------------------------------------------
/** Non-trivial strongly connected components (Tarjan, iterative-safe sizes). */
const sccs = (g: Map<string, string[]>): string[][] => {
  let n = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const on = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  const visit = (v: string): void => {
    idx.set(v, n);
    low.set(v, n);
    n++;
    stack.push(v);
    on.add(v);
    for (const w of g.get(v) ?? []) {
      if (!g.has(w)) continue;
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (g.get(v) ?? []).includes(v)) out.push(comp.sort());
    }
  };
  for (const v of g.keys()) if (!idx.has(v)) visit(v);
  return out;
};

/** Pinned: number of non-trivial import-cycle components over src/ (runtime
 *  edges). May only shrink; lower the pin when a cycle is removed. */
const CYCLE_COMPONENTS = 4;
/** Pinned: total files inside those components. */
const CYCLE_FILES = 8;

test("module layers: import-cycle components across src/ are pinned and only shrink", () => {
  const comps = sccs(graph(repoRoot()));
  const files = comps.reduce((a, c) => a + c.length, 0);
  console.log(`import cycles: ${comps.length} components, ${files} files\n${comps.map((c) => "  " + c.join(" <-> ")).join("\n")}`);
  assert.ok(comps.length <= CYCLE_COMPONENTS, `${comps.length} cycle components > pinned ${CYCLE_COMPONENTS}: a new import cycle`);
  assert.ok(files <= CYCLE_FILES, `${files} files in cycles > pinned ${CYCLE_FILES}`);
  assert.equal(comps.length, CYCLE_COMPONENTS, "fewer cycles than pinned: lower CYCLE_COMPONENTS (the pin only shrinks)");
  assert.equal(files, CYCLE_FILES, "fewer cycle files than pinned: lower CYCLE_FILES");
});

test("module layers: the cycle finder sees a synthetic cycle", () => {
  const g = new Map<string, string[]>([["a", ["b"]], ["b", ["c"]], ["c", ["a"]], ["d", ["a"]], ["e", ["e"]]]);
  assert.deepEqual(sccs(g).map((c) => c.join()).sort(), ["a,b,c", "e"]);
});

// ---- SA0 facade export pin ------------------------------------------------
test("module layers: src/passes/ast.ts exported names are pinned", () => {
  const text = readFileSync(join(repoRoot(), "src/passes/ast.ts"), "utf8");
  const names = new Set<string>();
  for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:declare\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]!);
  for (const m of text.matchAll(/^export\s+(type\s+)?\{([^}]*)\}/gm))
    for (const part of m[2]!.split(",")) {
      const t = part.trim().replace(/^type\s+/, "");
      if (t === "") continue;
      names.add(t.split(/\s+as\s+/).pop()!.trim());
    }
  const actual = [...names].sort();
  const PINNED: string[] = [
    'AST_PASS_WORK_DEFAULT',
    'AstApplyResult',
    'AstInterpose',
    'ClassMember',
    'ClassSite',
    'DeadStoreAnalysis',
    'DefUse',
    'EMITTED_INTRINSIC_NAMES',
    'Effect',
    'Expr',
    'ExpressionOnlyOptions',
    'FrameVisitor',
    'IdentUses',
    'JsxAttr',
    'JsxChild',
    'JsxFactory',
    'LiveViolation',
    'LiveViolationKind',
    'ObjectProp',
    'Origin',
    'Param',
    'Pattern',
    'PatternElement',
    'Slot',
    'SlotField',
    'SpreadProp',
    'Stmt',
    'StoreRecogniser',
    'Visitor',
    '_expressionOnlyCheckDiffProbe',
    '_hasPendingSpliceWindowForTests',
    '_nullCertStatsForTests',
    '_parseBytesForTests',
    '_resetNullCertStatsForTests',
    '_setColdRegisterUsesProbeForTests',
    '_setExpressionOnlyCheckDiffProbeForTests',
    '_setNullCertRefusalSpyForTests',
    '_setNullCertificatesForTests',
    'analyzeWith',
    'applyAnalysis',
    'applyAstPasses',
    'carryFnBodyFacts',
    'checkOneStatementRewrite',
    'childLists',
    'childSlots',
    'classDefinitionParts',
    'classParts',
    'classSiteAt',
    'closedInitialiser',
    'collapseAnonWrappers',
    'continuationAfter',
    'ctorLocals',
    'deadCallStores',
    'defUse',
    'deletedStoreLive',
    'droppedExceptionLiveWrite',
    'edit',
    'effectSequence',
    'emitterDefineValue',
    'enclosingResumeBody',
    'exceptionLiveDeletion',
    'exceptionLiveRegisters',
    'exprChildren',
    'expressionOnlyCheck',
    'firstReadOrder',
    'freeNames',
    'handlerEndsAbruptly',
    'hoistCrossesLiveThrow',
    'identUses',
    'identUsesMany',
    'identicalTree',
    'isEmitterReflectCallee',
    'isHelperCall',
    'isNewObjectParentOf',
    'isPure',
    'isPureStmt',
    'isRegisterName',
    'isSafeIdentifier',
    'jsonEqual',
    'jsxParts',
    'jsxToCall',
    'labelUses',
    'leavesEarly',
    'liveAfter',
    'liveOnEntry',
    'mapChildLists',
    'mapExpr',
    'mapExprChildren',
    'mapPattern',
    'mapStmts',
    'nameOnlyExpr',
    'newlyLiveOnEntry',
    'noteRegisterUsesSplice',
    'opcodeAt',
    'originOf',
    'p',
    'parses',
    'parsesInContextOf',
    'printProgram',
    'propParts',
    'regDeadAfter',
    'regDeadAfterTail',
    'regThrowLive',
    'registerUses',
    'registerUsesIfMemoised',
    'renderComputedKey',
    'sameFrameBody',
    'seededDefine',
    'seededDefineOf',
    'spliceList',
    'stmtLists',
    'stmtRegisterUses',
    'storeLiveAfter',
    'unwrapNameOnly',
    'uses',
    'walk',
    'walkFrame',
    'walkPattern'
  ];
  assert.deepEqual(actual, PINNED, "ast.ts export list changed: update PINNED deliberately (R5)");
});

// ---- R2: the ast.ts facade is pure re-export (slice A4) -------------------
/** Statements of a facade file that are not `export {…} from` / `export type
 *  {…} from` (comments and blank lines ignored): local declarations, imports,
 *  anything else. Design split-ast-match-lower R2 pins this at zero. */
const facadeLocals = (text: string): string[] => {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const stmts = code.split(/;\s*(?:\n|$)/).map((t) => t.trim()).filter((t) => t !== "");
  return stmts.filter((t) => !/^export\s+(type\s+)?\{[^}]*\}\s*from\s*"[^"]+"$/.test(t));
};

test("module layers: src/passes/ast.ts has zero local declarations (R2)", () => {
  assert.deepEqual(facadeLocals(readFileSync(join(repoRoot(), "src/passes/ast.ts"), "utf8")), [], "ast.ts is re-exports only: declare it in an ast-*.ts module and re-export it");
});

test("module layers: R2 vacuity, a local declaration or import in a facade is flagged", () => {
  const ok = '// c\nexport { a, b } from "./x.ts";\nexport type {\n  C,\n  D,\n} from "./y.ts";\n/** doc */\nexport { e, type F } from "./z.ts";\n';
  assert.deepEqual(facadeLocals(ok), []);
  assert.equal(facadeLocals(ok + "export function f(): void {}\n").length, 1);
  assert.equal(facadeLocals(ok + 'import { g } from "./g.ts";\n').length, 1);
  assert.equal(facadeLocals(ok + "const h = 1;\n").length, 1);
});
