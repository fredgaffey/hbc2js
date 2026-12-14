// The single-rung test harness (explicit-ladder slice H2,
// design/explicit-ladder §3; docs/specs/07-pass-ladder.md "Testing one rung").
//
// `snapshotBefore(rung, fixture)` decompiles the fixture once, serially, with
// `PassPipelineOptions.observe` set, and records the exact input every rung
// received for every function: the production pipeline's own trees, so a
// parent's snapshot contains children that went through the whole ladder
// (re-running a prefix with `only:` would hand the rung a different input).
// `runRung(point)` then runs that one rung alone on the recorded input,
// through the real drivers (`applyPasses` / `applyAstPasses`) and the real
// context builders (`stageAContext` / `stageBContext`), so a test can assert
// on before/after for exactly one rung.
//
// Serial only: `observe` is a closure and cannot cross the stage-A worker
// boundary, so this never uses `decompileParallel`/`stageAResults`.
// Caching is in-process (one decompile per fixture bytes + opt-in set records
// every rung at once); there is no disk cache yet.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile, prepareModule } from "../../src/decompile.ts";
import type { ModuleAnalysis } from "../../src/cfg/index.ts";
import type { FunctionCfg } from "../../src/cfg/types.ts";
import type { Stmt as AstStmt } from "../../src/emit/ast.ts";
import { printProgram } from "../../src/emit/print.ts";
import type { Diagnostic } from "../../src/errors.ts";
import { applyAstPasses } from "../../src/passes/ast.ts";
import { applyPasses } from "../../src/passes/driver.ts";
import { astPassHook, passHook, stageAContext, stageBContext, type PassPipelineOptions } from "../../src/passes/index.ts";
import { gateAllows } from "../../src/passes/ladder.ts";
import { buildModuleView, type ModuleView } from "../../src/passes/tree.ts";
import type { AbandonedRecord, AppliedRecord, Pass, RungObservation } from "../../src/passes/types.ts";
import { printTree } from "../../src/structure/index.ts";
import type { Stmt, StructuredFunction } from "../../src/structure/ir.ts";
import { ladderEntry } from "./ladder.ts";
import { repoRoot } from "./paths.ts";

/** A construct fixture (`tests/fixtures/constructs/<construct>/v<v>.hbc`), or raw bytes. */
export type FixtureRef = { readonly construct: string; readonly v: number } | { readonly bytes: Uint8Array; readonly name: string };

type Tree = StructuredFunction | readonly AstStmt[];
type FuncNode = AstStmt & { readonly k: "func" };

/** What the production pipeline did right after this input: the next
 *  observation of the same function (the next rung's input, or `"<end>"`). */
export interface ObservedAfter {
  readonly before: string;
  readonly tree: Tree;
  readonly applied: readonly string[];
  readonly workSpent?: number;
}

/** One function's input at one ladder point. */
export interface RungInput {
  readonly stage: "A" | "B";
  readonly functionIndex: number;
  readonly tree: Tree;
  /** Rungs that fired earlier on this function (`ctx.applied` in production). */
  readonly applied: readonly string[];
  /** Stage B: work budget already spent on this function. */
  readonly workSpent?: number;
  /** The production pipeline's next observation of this function. */
  readonly observedAfter: ObservedAfter;
  readonly cfg: FunctionCfg;
  /** Stage B: the `k:"func"` node `astPassHook` received (params for `stageBContext`). */
  readonly fnNode?: FuncNode;
}

export interface RungSnapshot {
  readonly rung: string;
  readonly fixture: FixtureRef;
  readonly hbcVersion: number;
  /** The rung's gate excludes this module's (version, layout): no inputs. */
  readonly gatedOut: boolean;
  readonly inputs: readonly RungInput[];
  /** Printed input trees (see `printInputs`). */
  readonly text: string;
  /** Shared with every point of the same snapshot. */
  readonly analysis: ModuleAnalysis;
  readonly moduleView: ModuleView;
}

export interface RungFunctionResult {
  readonly before: RungInput;
  readonly after: Tree;
  readonly applied: readonly AppliedRecord[];
  readonly abandoned: readonly AbandonedRecord[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface RungResult {
  readonly fired: boolean;
  readonly perFunction: ReadonlyMap<number, RungFunctionResult>;
  /** Printed `after` trees, same layout as `RungSnapshot.text`. */
  readonly text: string;
}

const fixtureName = (fx: FixtureRef): string => ("construct" in fx ? `${fx.construct}/v${fx.v}` : fx.name);

function fixtureBytes(fx: FixtureRef): Uint8Array {
  if ("bytes" in fx) return fx.bytes;
  return new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fx.construct, `v${fx.v}.hbc`)));
}

/** The HBC versions a construct fixture is compiled for (plain `v<N>.hbc` only). */
export function fixtureVersions(construct: string): readonly number[] {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", construct);
  return readdirSync(dir)
    .map((f) => /^v(\d+)\.hbc$/.exec(f)?.[1])
    .filter((v): v is string => v !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/** Print one tree: `printTree` (stage A) or `printProgram` (stage B). */
export function printRungTree(t: Tree): string {
  return Array.isArray(t) ? printProgram(t as readonly AstStmt[]) : printTree(t as StructuredFunction);
}

function printInputs(rows: readonly { readonly functionIndex: number; readonly tree: Tree }[]): string {
  return rows.map((r) => `// fn#${r.functionIndex}\n${printRungTree(r.tree)}`).join("\n");
}

interface Snapshot {
  readonly analysis: ModuleAnalysis;
  readonly moduleView: ModuleView;
  readonly hbcVersion: number;
  readonly layoutClass: string;
  readonly byRung: ReadonlyMap<string, RungInput[]>;
}

const memo = new Map<string, Map<string, Snapshot>>();

function snapshotKey(bytes: Uint8Array): string {
  // Fixture bytes are small; identity by content without a hash dependency.
  return `${bytes.length}:${Buffer.from(bytes).toString("base64")}`;
}

/** Deep-freeze a snapshot tree so a rung that mutates its input in place throws instead of silently
 *  corrupting the snapshot it is later compared against. Stops at cyclic/shared references already
 *  frozen and skips the control-flow `graph` (shared analysis data, not part of the rung's tree). */
function deepFreeze<T>(v: T): T {
  if (v === null || typeof v !== "object" || Object.isFrozen(v)) return v;
  Object.freeze(v);
  for (const [k, c] of Object.entries(v as Record<string, unknown>)) if (k !== "graph") deepFreeze(c);
  return v;
}

/** One serial decompile with `observe` set; records every rung's inputs. */
function snapshot(bytes: Uint8Array, optIn: readonly string[]): Snapshot {
  const bk = snapshotKey(bytes);
  const ok = [...optIn].sort().join(",");
  const hit = memo.get(bk)?.get(ok);
  if (hit !== undefined) return hit;

  const prepared = prepareModule(bytes);
  const { analysis } = prepared;
  // One "run" per hook call: observations of one function in one stage, in order.
  type Obs = { readonly p: RungObservation; readonly run: number; readonly cfg: FunctionCfg; readonly fnNode?: FuncNode };
  const seen: Obs[] = [];
  let run = 0;
  let current: { cfg: FunctionCfg; fnNode?: FuncNode } | null = null;
  const passOpts: PassPipelineOptions = { ...(optIn.length > 0 ? { optIn } : {}), observe: (p) => seen.push({ p, run, cfg: current!.cfg, ...(current!.fnNode !== undefined ? { fnNode: current!.fnNode } : {}) }) };
  // The same hooks `decompile` builds for a serial run (no timings, no
  // stageAResults), wrapped only to know which function/cfg is in flight.
  const aHook = passHook(analysis, passOpts);
  const bHook = astPassHook(analysis, passOpts);
  decompile(bytes, {
    prepared,
    passes: passOpts,
    emit: {
      passes: (fn, cfg) => {
        run++;
        current = { cfg };
        return aHook(fn, cfg);
      },
      astPasses: (fn, cfg) => {
        run++;
        current = fn.k === "func" ? { cfg, fnNode: fn as FuncNode } : { cfg };
        return bHook(fn, cfg);
      },
    },
  });

  const byRung = new Map<string, RungInput[]>();
  for (let i = 0; i < seen.length; i++) {
    const o = seen[i]!;
    if (o.p.before === "<end>") continue;
    const n = seen[i + 1];
    if (n === undefined || n.run !== o.run) throw new Error(`rung harness: observation of "${o.p.before}" fn#${o.p.functionIndex} has no successor (no "<end>")`);
    const input: RungInput = {
      stage: o.p.stage,
      functionIndex: o.p.functionIndex,
      tree: o.p.tree,
      applied: o.p.applied,
      ...(o.p.workSpent !== undefined ? { workSpent: o.p.workSpent } : {}),
      observedAfter: { before: n.p.before, tree: n.p.tree, applied: n.p.applied, ...(n.p.workSpent !== undefined ? { workSpent: n.p.workSpent } : {}) },
      cfg: o.cfg,
      ...(o.fnNode !== undefined ? { fnNode: o.fnNode } : {}),
    };
    let list = byRung.get(o.p.before);
    if (list === undefined) byRung.set(o.p.before, (list = []));
    list.push(input);
  }
  for (const list of byRung.values()) for (const i of list) (deepFreeze(i.tree), deepFreeze(i.observedAfter.tree));
  const snap: Snapshot = {
    analysis,
    moduleView: buildModuleView(analysis),
    hbcVersion: analysis.module.header.version,
    layoutClass: analysis.module.layout.layoutClass,
    byRung,
  };
  let inner = memo.get(bk);
  if (inner === undefined) memo.set(bk, (inner = new Map()));
  inner.set(ok, snap);
  return snap;
}

/** Input to rung `name` for every function, as the default pipeline (plus
 *  `optIn`; an opt-in rung switches itself on) delivers it. Cached per
 *  (fixture bytes, opt-in set). */
export function snapshotBefore(name: string, fx: FixtureRef, opts: { readonly optIn?: readonly string[] } = {}): RungSnapshot {
  const entry = ladderEntry(name);
  const optIn = [...(opts.optIn ?? []), ...(entry.optIn === true && !(opts.optIn ?? []).includes(name) ? [name] : [])];
  const snap = snapshot(fixtureBytes(fx), optIn);
  const inputs = snap.byRung.get(name) ?? [];
  const gatedOut = !gateAllows(entry.gate, snap.hbcVersion, snap.layoutClass as Parameters<typeof gateAllows>[2]);
  if (gatedOut && inputs.length > 0) throw new Error(`rung harness: "${name}" is gated out at v${snap.hbcVersion}/${snap.layoutClass} yet ran`);
  return { rung: name, fixture: fx, hbcVersion: snap.hbcVersion, gatedOut, inputs, text: printInputs(inputs), analysis: snap.analysis, moduleView: snap.moduleView };
}

/** Run exactly that rung (or a variant via `opts.pass`) on a snapshot's inputs, nothing else. */
export function runRung(point: RungSnapshot, opts: { readonly pass?: Pass } = {}): RungResult {
  const pass = opts.pass ?? ladderEntry(point.rung);
  const perFunction = new Map<number, RungFunctionResult>();
  const rows: { functionIndex: number; tree: Tree }[] = [];
  let fired = false;
  for (const input of point.inputs) {
    const diagnostics: Diagnostic[] = [];
    const diag = (d: Diagnostic): void => {
      diagnostics.push(d);
    };
    let after: Tree;
    let applied: readonly AppliedRecord[];
    let abandoned: readonly AbandonedRecord[];
    let driverDiags: readonly Diagnostic[];
    if (input.stage === "A") {
      const r = applyPasses(input.tree as StructuredFunction, [pass as Pass<Stmt>], stageAContext(point.analysis, point.moduleView, input.cfg, diag));
      after = r.fn;
      ({ applied, abandoned } = r);
      driverDiags = r.diagnostics;
    } else {
      if (input.fnNode === undefined) throw new Error(`rung harness: stage-B input fn#${input.functionIndex} has no func node`);
      const r = applyAstPasses(input.tree as readonly AstStmt[], [pass as Pass<readonly AstStmt[]>], stageBContext(point.analysis, point.moduleView, input.fnNode, input.cfg, diag));
      after = r.body;
      ({ applied, abandoned } = r);
      driverDiags = r.diagnostics;
    }
    if (applied.length > 0) fired = true;
    perFunction.set(input.functionIndex, { before: input, after, applied, abandoned, diagnostics: [...diagnostics, ...driverDiags] });
    rows.push({ functionIndex: input.functionIndex, tree: after });
  }
  return { fired, perFunction, text: printInputs(rows) };
}

/** Snapshot + run for every version `construct` is compiled for whose gate
 *  admits the rung. */
export function runRungAcross(name: string, construct: string): ReadonlyMap<number, RungResult> {
  const out = new Map<number, RungResult>();
  for (const v of fixtureVersions(construct)) {
    const p = snapshotBefore(name, { construct, v });
    if (!p.gatedOut) out.set(v, runRung(p));
  }
  return out;
}

export { fixtureName };
