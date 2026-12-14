// L5 (spec-test-speed §3.6.5): record load-flaky / rerun-unexplained tests as kind=infra rows in the
// shared findings DB. Written ONLY when HBC2JS_FINDINGS_DB is set (never a per-worktree default); a DB
// error is returned, never thrown, so it can never change the gate's exit status.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

export const SOURCE = "gate-env";
export const CHRONIC_ROWS = 3;
export const CHRONIC_SHAS = 2;
export const CHRONIC_DAYS = 14;

/** infra:<kind>:<repo-relative file>:<first 10 hex of sha1(top-level title)> */
export function signature(kind, file, title) {
  return `infra:${kind}:${file ?? "(stage)"}:${createHash("sha1").update(String(title)).digest("hex").slice(0, 10)}`;
}

// tools/run-tests.mjs writes the outcome as `verdict` ("real" | "load-flaky" | "rerun-passed-unexplained");
// `outcome` / `verdictDetail` are accepted for hand-built reports.
const outcomeOf = (g) => g.outcome ?? g.verdictDetail ?? g.verdict ?? null;

/** Rows (not yet inserted) for the load-flaky and rerun-passed-unexplained failures of a gate report. */
export function buildRows(report) {
  const last = [...(report.load ?? [])].reverse().find((s) => s.busyCores != null || s.swapUsedMB != null) ?? (report.load ?? []).at(-1) ?? {};
  const rows = [];
  for (const g of report.failures ?? []) {
    const unexplained = outcomeOf(g) === "rerun-passed-unexplained";
    if (g.verdict !== "load-flaky" && !unexplained) continue;
    const label = unexplained ? "rerun-unexplained" : "load-flaky";
    const cls = (g.classes ?? []).join("+");
    const file = g.file ?? "(stage)";
    rows.push({
      source: SOURCE, kind: "infra", severity: "low",
      cluster: signature(label, file, g.title),
      summary: `${label} (${cls}): ${String(g.title).slice(0, 120)}`,
      repro: g.file ? `npm test -- ${g.file} --test-name-pattern='^${String(g.title).replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$'` : null,
      detail: JSON.stringify({
        sha: report.sha ?? null, runId: report.runId ?? null, class: cls,
        firstMs: g.attempts?.[0]?.durationMs ?? null, rerunMs: g.attempts?.[1]?.durationMs ?? null,
        load5: last.loadavg?.[1] ?? null, busyCores: last.busyCores ?? null, swapUsedMB: last.swapUsedMB ?? null, swapPagesS: last.swapPagesS ?? null,
        outcome: unexplained ? "rerun-passed-unexplained" : "load-flaky",
      }),
    });
  }
  return rows;
}

const SCHEMA = `PRAGMA busy_timeout=10000;
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY, ts TEXT NOT NULL DEFAULT (datetime('now')),
  source TEXT NOT NULL, app TEXT, hbc INTEGER, module INTEGER, fn INTEGER,
  kind TEXT NOT NULL DEFAULT 'other', severity TEXT NOT NULL DEFAULT 'medium',
  cluster TEXT NOT NULL, summary TEXT NOT NULL, repro TEXT, detail TEXT,
  status TEXT NOT NULL DEFAULT 'open', note TEXT);
CREATE INDEX IF NOT EXISTS f_cluster ON findings(cluster);
CREATE INDEX IF NOT EXISTS f_status ON findings(status);`;
const sqlTs = (ms) => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, "");

const requireSqlite = () => createRequire(import.meta.url)("node:sqlite");
function openSync(path) {
  const { DatabaseSync } = requireSqlite();
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}

/** Insert rows into the DB at `dbPath` (undefined -> nothing is written). */
export function recordFindings(dbPath, rows, { now = Date.now() } = {}) {
  if (!dbPath) return { recorded: false, reason: "HBC2JS_FINDINGS_DB unset" };
  let db;
  try {
    db = openSync(dbPath);
    const ins = db.prepare(`INSERT INTO findings (ts, source, kind, severity, cluster, summary, repro, detail) VALUES (?,?,?,?,?,?,?,?)`);
    db.exec("BEGIN");
    for (const r of rows) ins.run(sqlTs(now), r.source, r.kind, r.severity, r.cluster, r.summary, r.repro ?? null, r.detail ?? null);
    db.exec("COMMIT");
    return { recorded: rows.length };
  } catch (e) {
    return { recorded: false, error: String(e?.message ?? e) };
  } finally { try { db?.close(); } catch { /* ignore */ } }
}

/** Open infra clusters with >= 3 rows from >= 2 distinct shas in the last 14 days. */
export function chronic(dbPath, { now = Date.now(), days = CHRONIC_DAYS, minRows = CHRONIC_ROWS, minShas = CHRONIC_SHAS } = {}) {
  if (!dbPath) return [];
  let db;
  try {
    db = openSync(dbPath);
    return db.prepare(`SELECT cluster, COUNT(*) n, COUNT(DISTINCT json_extract(detail, '$.sha')) shas FROM findings
      WHERE kind='infra' AND status='open' AND ts >= ? GROUP BY cluster HAVING n >= ? AND shas >= ? ORDER BY n DESC`)
      .all(sqlTs(now - days * 86400_000), minRows, minShas).map((r) => ({ cluster: r.cluster, n: Number(r.n), shas: Number(r.shas) }));
  } catch { return []; } finally { try { db?.close(); } catch { /* ignore */ } }
}
