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

/** Lenient JSONL (child-timeouts.jsonl: a lost record only makes a failure real, never eligible). */
export function parseJsonl(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn line: ignore */ }
  }
  return out;
}

/**
 * Read outcomes.jsonl fail-closed: {outcomes, end, bad}. `end` is the reporter's final
 * {"end":true,counts} line; `bad` counts unparseable lines (and any second end line).
 */
export function readVerdict(text) {
  const outcomes = [];
  let end = null;
  let bad = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { bad++; continue; }
    if (o && o.end === true) { if (end) bad++; else end = o; continue; }
    if (!o || !Array.isArray(o.path) || typeof o.status !== "string") { bad++; continue; }
    outcomes.push(o);
  }
  return { outcomes, end, bad };
}

/**
 * Why the outcomes cannot be trusted to explain the stage's exit, or null. Any unparseable line is
 * a problem; after a non-zero exit the end line is required and its counts must match what was read
 * (a lost real-failure line must not let the exit be blamed on an eligible test).
 */
export function verdictProblem(v, exitStatus) {
  if (v.bad > 0) return `${v.bad} unparseable outcome line(s)`;
  if (exitStatus === 0) return null;
  if (!v.end) return "no end line in outcomes.jsonl";
  const c = v.end.counts ?? {};
  const fails = v.outcomes.filter((o) => o.status === "fail").length;
  if (c.rows !== v.outcomes.length || c.fail !== fails) return `outcome count mismatch (end line rows ${c.rows} fail ${c.fail}; read ${v.outcomes.length} / ${fails})`;
  return null;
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
    && isPrefix(r.path, o.path))) cls = "child-timeout-swallowed";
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
        const topCount = outcomes.filter((t) => t.path.length === 1 && t.path[0] === title && norm(t.file) === file).length;
        groups.set(key, { file: o.file, title, topCount, leaves: [], durationMs: top?.durationMs ?? o.durationMs ?? null });
      }
      const cls = classifyFailure(o, ff, timeoutRecords);
      groups.get(key).leaves.push({ path: o.path, class: cls, failureType: o.failureType, codes: o.codes ?? [], message: o.message });
    }
  }
  return [...groups.values()].map((g) => {
    const classes = [...new Set(g.leaves.map((l) => l.class))];
    return { ...g, classes, eligible: Boolean(g.file) && g.title !== "" && g.leaves.every((l) => ELIGIBLE_CLASSES.includes(l.class)) };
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

/**
 * The rerun shows the group passing only if (a) it ran the same number of top-level tests with that
 * title as the first run (duplicate titles from a loop are one group) and every one of them passed,
 * and (b) every originally failing leaf path ran again and passed (a skipped leaf is not a pass).
 */
export function rerunPassed(group, rerunOutcomes) {
  const inFile = rerunOutcomes.filter((o) => norm(o.file) === norm(group.file));
  const tops = inFile.filter((o) => samePath(o.path, [group.title]));
  if (tops.length === 0 || tops.length !== (group.topCount ?? 1) || tops.some((o) => o.status !== "pass")) return false;
  return (group.leaves ?? []).every((l) => {
    const m = inFile.filter((o) => samePath(o.path, l.path));
    return m.length > 0 && m.every((o) => o.status === "pass");
  });
}

/**
 * busy_cores from a scheduler's slots.json (text + mtime), or null when it is missing, malformed or
 * older than maxAgeMs: a stale sample says nothing about the stage that just ran.
 */
export function slotsBusyCores(text, mtimeMs, now, maxAgeMs = 10 * 60_000) {
  if (!(now - mtimeMs <= maxAgeMs)) return null;
  try {
    const b = JSON.parse(text)?.busy_cores;
    return typeof b === "number" && Number.isFinite(b) ? b : null;
  } catch { return null; }
}

/**
 * Was the machine overloaded while the failing stage ran? Samples are {busyCores, loadavg}. If any
 * sample has a busy-cores value that signal decides alone; otherwise max(load1, load5). Loaded iff
 * the peak exceeds the core count. A timeout that passes when rerun alone without this evidence is
 * "rerun-passed-unexplained" (real): a deadlock, order-dependent state or a race also looks like that.
 */
export function loadEvidence(samples, cores) {
  const busy = samples.map((x) => x.busyCores).filter((b) => typeof b === "number");
  const signal = busy.length > 0 ? "busy-cores" : "loadavg";
  const vals = busy.length > 0 ? busy : samples.filter((x) => Array.isArray(x.loadavg)).map((x) => Math.max(x.loadavg[0], x.loadavg[1]));
  const peak = vals.length > 0 ? Math.max(...vals) : null;
  return { loaded: peak !== null && peak > cores, signal, peak, cores };
}
