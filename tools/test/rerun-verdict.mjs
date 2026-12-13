// Pure verdict logic for tools/run-tests.mjs (spec-test-speed §3.6.1, slice L1).
// A failed top-level test is eligible for the automatic rerun only if EVERY failing leaf under it
// is in one of five classes, recognised from structured fields (failureType, error codes, the
// preload's child-timeouts.jsonl) -- never from titles or message text, which any test can print.
import { resolve } from "node:path";

export const CHILD_TIMEOUT_CODE = "ERR_HBC2JS_CHILD_TIMEOUT";
export const BUDGET_CODE = "ERR_HBC2JS_BUDGET";
export const ELIGIBLE_CLASSES = ["runner-timeout", "cancelled-by-timeout", "child-timeout", "child-timeout-swallowed", "budget"];
// Never eligible whatever else is recorded.
const NEVER = new Set(["hookFailure", "uncaughtException", "unhandledRejection", "parentAlreadyFinished"]);
const E2E_SMOKE = /tests[\\/]gate[\\/]ui[\\/]e2e-smoke/;

export function parseJsonl(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn line: ignore */ }
  }
  return out;
}

const norm = (f) => (f ? resolve(f) : "");
const isPrefix = (a, b) => a.length <= b.length && a.every((x, i) => x === b[i]);
const samePath = (a, b) => a.length === b.length && isPrefix(a, b);

/** Class of one failing outcome; `fileFailures` are the failing outcomes of the same file. */
export function classifyFailure(o, fileFailures, timeoutRecords) {
  const ft = o.failureType;
  if (NEVER.has(ft)) return ft;
  let cls;
  if (ft === "testTimeoutFailure") cls = "runner-timeout";
  else if (ft === "cancelledByParent") {
    // walk up past cancelled ancestors; the first one that failed for its own reason decides
    let anc = null;
    for (let n = o.path.length - 1; n >= 1; n--) {
      const a = fileFailures.find((f) => samePath(f.path, o.path.slice(0, n)));
      if (a && a.failureType !== "cancelledByParent") { anc = a; break; }
    }
    cls = anc?.failureType === "testTimeoutFailure" ? "cancelled-by-timeout" : "cancelledByParent";
  } else if ((o.codes ?? []).includes(CHILD_TIMEOUT_CODE)) cls = "child-timeout";
  else if ((o.codes ?? []).includes(BUDGET_CODE)) cls = "budget";
  else if (o.path.length > 0 && timeoutRecords.some((r) => norm(r.file) === norm(o.file) && Array.isArray(r.path) && r.path.length > 0
    && (isPrefix(r.path, o.path) || isPrefix(o.path, r.path)))) cls = "child-timeout-swallowed";
  else cls = o.errorCode === "ERR_ASSERTION" ? "assertion" : (ft ?? "unknown");
  if (E2E_SMOKE.test(o.file ?? "") && cls !== "runner-timeout") return cls === "assertion" ? cls : `${cls} (e2e-smoke)`;
  return cls;
}

/**
 * Group failures by top-level test. Returns [{file, title, eligible, classes, leaves, durationMs}].
 * A non-leaf failure counts unless it is only "subtestsFailed" (its children carry the reason).
 */
export function classify(outcomes, timeoutRecords = []) {
  const fails = outcomes.filter((o) => o.status === "fail");
  const byFile = new Map();
  for (const o of fails) {
    const k = norm(o.file);
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push(o);
  }
  const groups = new Map();
  for (const [file, ff] of byFile) {
    for (const o of ff) {
      const hasFailingChild = ff.some((c) => c !== o && c.path.length > o.path.length && isPrefix(o.path, c.path));
      if (hasFailingChild && o.failureType === "subtestsFailed") continue;
      const title = o.path[0] ?? "";
      const key = JSON.stringify([file, title]);
      if (!groups.has(key)) {
        const top = ff.find((t) => t.path.length === 1 && t.path[0] === title);
        groups.set(key, { file: o.file, title, leaves: [], durationMs: top?.durationMs ?? o.durationMs ?? null });
      }
      const cls = classifyFailure(o, ff, timeoutRecords);
      groups.get(key).leaves.push({ path: o.path, class: cls, failureType: o.failureType, codes: o.codes ?? [], message: o.message });
    }
  }
  return [...groups.values()].map((g) => {
    const classes = [...new Set(g.leaves.map((l) => l.class))];
    return { ...g, classes, eligible: g.title !== "" && g.leaves.every((l) => ELIGIBLE_CLASSES.includes(l.class)) };
  });
}

/** Escape a title for `--test-name-pattern='^…$'`. */
export function exactTitlePattern(title) {
  return `^${title.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`;
}

/** Decide what to rerun. Returns {toRerun, overloaded}. */
export function planRerun(groups, { max = 5, mode = "on" } = {}) {
  const eligible = groups.filter((g) => g.eligible);
  if (mode === "off" || eligible.length === 0) return { toRerun: [], overloaded: false, eligible: eligible.length };
  if (eligible.length > max) return { toRerun: [], overloaded: true, eligible: eligible.length };
  return { toRerun: eligible, overloaded: false, eligible: eligible.length };
}

/** load-flaky only if the rerun's outcomes show that exact top-level {file, path} passed. */
export function rerunPassed(group, rerunOutcomes) {
  return rerunOutcomes.some((o) => o.status === "pass" && norm(o.file) === norm(group.file) && samePath(o.path, [group.title]));
}
