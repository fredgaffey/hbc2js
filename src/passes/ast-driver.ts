// Moved verbatim from ./ast.ts (split slice A4, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
// F1's stage-B driver: `applyAstPasses` mirrors
// `driver.ts`'s `applyPasses` at the granularity F1 specifies — a statement
// list, not a tree node — with a cheaper whole-function guard (`parses`
// once per pass, not the stage-A round-trip per site).
import { passTimingNow, recordPassTime } from "./timing.ts";
import type { Diagnostic } from "../errors.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Stmt } from "../emit/ast.ts";
import type { AbandonedRecord, AppliedRecord, CheckResult, LadderObserver, Pass, PassContext } from "./types.ts";
import { spliceList, stmtLists } from "./ast-sites.ts";
import { setLivenessFrame } from "./liveness.ts";
import { parses } from "./ast-guard.ts";

// ---------------------------------------------------------------------------
// F1 — the stage-B driver.
// ---------------------------------------------------------------------------

export interface AstApplyResult {
  readonly body: readonly Stmt[];
  readonly applied: readonly AppliedRecord[];
  readonly abandoned: readonly AbandonedRecord[];
  readonly diagnostics: readonly Diagnostic[];
}

/** Mirrors `driver.ts`'s `MAX_SITES_PER_PASS`: the real backstop behind "a
 *  refused site is never retried" for a matcher that keeps matching. */
const MAX_SITES_PER_PASS = 10_000;

/** The per-function work budget of `applyAstPasses`, in statement visits:
 *  every site round (one `firstAstMatch` scan + rewrite + check) is charged
 *  the function's statement count. The drivers rescan from the top after
 *  every accepted site and most rungs' `match`/`check` are linear in the
 *  list, so a long straight-line body is cubic overall -- corpus a05's
 *  icon-registry factory (7,070 `Object.defineProperty` getters, ~42k
 *  statements) ran for hours. Deterministic (no clock): past the budget the
 *  pass in flight is reverted, the remaining passes are skipped for that
 *  function only, and `W_PASS_BUDGET` says so; the function keeps its
 *  verified pre-pass body, so the output stays correct, only less readable.
 *  `HBC2JS_AST_PASS_WORK` overrides it (tests). */
export const AST_PASS_WORK_DEFAULT = 400_000_000;
function astPassWorkBudget(): number {
  const env = process.env.HBC2JS_AST_PASS_WORK;
  const n = env === undefined || env === "" ? NaN : Number(env);
  return Number.isFinite(n) && n > 0 ? n : AST_PASS_WORK_DEFAULT;
}
/** Statements in `body`, nested lists included (the unit `applyAstPasses`
 *  charges per site round). */
function stmtCount(body: readonly Stmt[]): number {
  let n = 0;
  for (const list of stmtLists(body, { sameFrame: false })) n += list.length;
  return n;
}

type StmtListPass = Pass<readonly Stmt[]>;

/**
 * One pass at a time, innermost statement list first, until the pass stops
 * matching. Per site, only the rung's own `check` guards it (the stage-A
 * per-site round-trip is too expensive at this granularity); once per
 * (pass, function), after that pass's sites are exhausted, `parses` is the
 * whole-function guard — on failure this pass's work on this function is
 * reverted (not just abandoned site-by-site) and one `W_PASS_ABANDONED`
 * fires with reason `"whole-function parse failed"`.
 */
/** A body transform `applyAstPasses` runs once, immediately before the pass
 *  named `before` (or after the last pass when none has that name). The
 *  overlay's live-range names use it to fill `reg-split`'s webs right before
 *  `var-naming` (docs/RENAME.md); it must be a pure alpha-rename. */
export interface AstInterpose {
  readonly before: string;
  readonly apply: (body: readonly Stmt[]) => readonly Stmt[];
}

/** `observe` (explicit-ladder H1, tests only) is called with the input of
 *  every pass, immediately before it runs (after `interpose`), and once with
 *  `"<end>"`. */
export function applyAstPasses(fnBody: readonly Stmt[], passes: readonly StmtListPass[], base: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody">, interpose?: AstInterpose, observe?: LadderObserver): AstApplyResult {
  // The liveness module's frame root (strict-mode check only; restored on
  // every exit, including a re-entrant call or a crash).
  const prevFrame = setLivenessFrame(null);
  try {
    return applyAstPassesIn(fnBody, passes, base, interpose, observe);
  } finally {
    setLivenessFrame(prevFrame);
  }
}

function applyAstPassesIn(fnBody: readonly Stmt[], passes: readonly StmtListPass[], base: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody">, interpose?: AstInterpose, observe?: LadderObserver): AstApplyResult {
  const applied: AppliedRecord[] = [];
  const abandoned: AbandonedRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  const appliedNames: string[] = [];
  let current = fnBody;

  let interposed = interpose === undefined;
  const budget = astPassWorkBudget();
  let work = 0;
  let overBudget = false;
  for (const pass of passes) {
    if (overBudget) break;
    if (!interposed && pass.name === interpose!.before) {
      current = interpose!.apply(current);
      interposed = true;
    }
    observe?.({ stage: "B", before: pass.name, functionIndex: base.functionIndex, tree: current, applied: appliedNames.slice(), workSpent: work });
    const passStart = passTimingNow();
    const beforePass = current;
    const appliedCountBefore = applied.length;
    const refused = new Set<readonly Stmt[]>();
    // W_PASS_REFUSED (mirrors driver.ts): distinct (reason -> site
    // identities) this pass has reported refusing for the current function.
    const refusals = new Map<string, Set<unknown>>();
    const refuse = (node: unknown, reason: string): void => {
      let sites = refusals.get(reason);
      if (sites === undefined) refusals.set(reason, (sites = new Set()));
      sites.add(node);
    };
    let firedHere = false;
    const size = stmtCount(current);
    for (let guard = 0; guard < MAX_SITES_PER_PASS; guard++) {
      work += size;
      if (work > budget) {
        overBudget = true;
        break;
      }
      setLivenessFrame(current);
      const ctx: PassContext = { ...base, applied: appliedNames, fnBody: current, refuse };
      const site = firstAstMatch(current, pass, ctx, refused);
      if (site === null) break;
      const { list, match } = site;
      let after: readonly Stmt[];
      let verdict: CheckResult;
      try {
        after = pass.rewrite(match, ctx);
        verdict = pass.check(list, after, ctx);
      } catch (e) {
        throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw at fn#${match.at.functionIndex} @${match.at.offset}: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: match.at.functionIndex, section: "passes" });
      }
      if (!verdict.ok) {
        refused.add(list);
        abandoned.push({ pass: pass.name, at: match.at, reason: verdict.reason ?? "check failed" });
        continue;
      }
      current = spliceList(current, list, after);
      applied.push({ pass: pass.name, at: match.at });
      firedHere = true;
    }
    setLivenessFrame(null);
    for (const [reason, sites] of refusals) {
      diagnostics.push({ severity: "info", code: "W_PASS_REFUSED", message: `pass ${pass.name} refused ${sites.size} site(s): ${reason}`, context: { pass: pass.name, reason, count: sites.size } });
    }
    if (overBudget) {
      applied.length = appliedCountBefore;
      current = beforePass;
      diagnostics.push({
        severity: "warn",
        code: "W_PASS_BUDGET",
        message: `fn#${base.functionIndex}: AST passes stopped at "${pass.name}" after ${work} statement visits (budget ${budget}, ${size} statements); the function keeps its unrewritten body from there on`,
        context: { functionIndex: base.functionIndex, pass: pass.name, count: size },
      });
      break;
    }
    if (!firedHere) {
      recordPassTime(pass.name, passStart);
      continue;
    }
    const ok = parses(current);
    recordPassTime(pass.name, passStart);
    if (ok) {
      appliedNames.push(pass.name);
      continue;
    }
    // Whole-function guard failed: revert every site this pass accepted on
    // this function, and record one abandonment in their place.
    const lastOffset = applied[applied.length - 1]?.at.offset ?? 0;
    applied.length = appliedCountBefore;
    current = beforePass;
    abandoned.push({ pass: pass.name, at: { functionIndex: base.functionIndex, offset: lastOffset }, reason: "whole-function parse failed" });
  }
  for (const a of abandoned) {
    diagnostics.push({ severity: "info", code: "W_PASS_ABANDONED", message: `pass ${a.pass} left fn#${a.at.functionIndex} @${a.at.offset} as is: ${a.reason}`, context: { functionIndex: a.at.functionIndex, offset: a.at.offset } });
  }
  if (!interposed) current = interpose!.apply(current);
  observe?.({ stage: "B", before: "<end>", functionIndex: base.functionIndex, tree: current, applied: appliedNames.slice(), workSpent: work });
  return { body: current, applied, abandoned, diagnostics };
}

function firstAstMatch(fnBody: readonly Stmt[], pass: StmtListPass, ctx: PassContext, refused: ReadonlySet<readonly Stmt[]>): { list: readonly Stmt[]; match: NonNullable<ReturnType<StmtListPass["match"]>> } | null {
  for (const list of stmtLists(fnBody, { sameFrame: pass.sameFrame === true })) {
    if (refused.has(list)) continue;
    let m: ReturnType<StmtListPass["match"]>;
    try {
      m = pass.match(list, ctx);
    } catch (e) {
      throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw in match: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: ctx.functionIndex, section: "passes" });
    }
    if (m !== null) return { list, match: m };
  }
  return null;
}
