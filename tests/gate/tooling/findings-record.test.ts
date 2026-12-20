// spec-test-speed §3.6.5 (L5): load-flaky and rerun-unexplained tests are recorded as kind=infra
// findings, only into HBC2JS_FINDINGS_DB; 3 rows from 2 shas within 14 days is chronic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { repoRoot } from "../../support/paths.ts";
// @ts-expect-error plain .mjs
import { buildRows, chronic, recordFindings, signature } from "../../../tools/test/findings-record.mjs";

const root = repoRoot();
const tmp = () => mkdtempSync(join(tmpdir(), "hbc2js-findrec-"));
const report = (over: Record<string, unknown> = {}) => ({
  sha: "a".repeat(40), runId: "r1", argv: [], load: [{ at: "start", loadavg: [1, 2, 3] }, { at: "end", loadavg: [9, 8, 7], busyCores: 6, swapUsedMB: 1234, swapPagesS: 50 }],
  failures: [
    { file: "tests/gate/x/a.test.ts", title: "slow one", verdict: "load-flaky", classes: ["runner-timeout"], attempts: [{ durationMs: 600000 }, { durationMs: 4000 }] },
    { file: "tests/gate/x/b.test.ts", title: "odd", verdict: "real", outcome: "rerun-passed-unexplained", classes: ["child-timeout"], attempts: [{ durationMs: 5000 }, { durationMs: 900 }] },
    { file: "tests/gate/x/c.test.ts", title: "plain real", verdict: "real", classes: ["assertion"], attempts: [] },
  ], ...over });

test("signature: file plus first 10 hex of sha1(title); unexplained has its own prefix", () => {
  const h = createHash("sha1").update("slow one").digest("hex").slice(0, 10);
  assert.equal(signature("load-flaky", "tests/a.test.ts", "slow one"), `infra:load-flaky:tests/a.test.ts:${h}`);
  assert.equal(signature("rerun-unexplained", "tests/a.test.ts", "slow one"), `infra:rerun-unexplained:tests/a.test.ts:${h}`);
});

test("buildRows: load-flaky and unexplained only, with detail fields; tolerant of missing fields", () => {
  const rows = buildRows(report());
  assert.equal(rows.length, 2);
  assert.match(rows[0].cluster, /^infra:load-flaky:tests\/gate\/x\/a\.test\.ts:[0-9a-f]{10}$/);
  assert.match(rows[1].cluster, /^infra:rerun-unexplained:tests\/gate\/x\/b\.test\.ts:/);
  for (const r of rows) { assert.equal(r.kind, "infra"); assert.equal(r.source, "gate-env"); }
  const d = JSON.parse(rows[0].detail);
  assert.equal(d.sha, "a".repeat(40)); assert.equal(d.runId, "r1"); assert.equal(d.class, "runner-timeout");
  assert.equal(d.firstMs, 600000); assert.equal(d.rerunMs, 4000); assert.equal(d.busyCores, 6); assert.equal(d.swapUsedMB, 1234); assert.equal(d.load5, 8);
  assert.deepEqual(buildRows({ sha: "x", failures: [{ file: null, title: "t", verdict: "load-flaky" }] }).length, 1);
  assert.deepEqual(buildRows({ failures: [] }), []);
});

test("recordFindings writes only when a DB path is given; DB errors never throw", () => {
  const d = tmp();
  try {
    assert.deepEqual(recordFindings(undefined, buildRows(report())), { recorded: false, reason: "HBC2JS_FINDINGS_DB unset" });
    assert.equal(existsSync(join(d, "findings.sqlite")), false);
    const db = join(d, "f.sqlite");
    assert.equal(recordFindings(db, buildRows(report())).recorded, 2);
    const q = new DatabaseSync(db);
    assert.equal((q.prepare("SELECT COUNT(*) n FROM findings WHERE kind='infra' AND source='gate-env' AND status='open'").get() as { n: number }).n, 2);
    q.close();
    const bad = recordFindings(join(d, "no", "such", "dir", "f.sqlite"), buildRows(report()));
    assert.equal(bad.recorded, false); assert.ok(bad.error);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("chronic: >=3 open rows from >=2 shas within 14 days", () => {
  const d = tmp();
  try {
    const db = join(d, "f.sqlite");
    const now = Date.parse("2026-12-14T12:00:00Z");
    const mk = (sha: string, ageDays: number, title = "slow one") => {
      const r = buildRows(report({ sha, failures: [{ file: "tests/gate/x/a.test.ts", title, verdict: "load-flaky", classes: ["runner-timeout"], attempts: [] }] }));
      recordFindings(db, r, { now: now - ageDays * 86400_000 });
    };
    mk("1".repeat(40), 1); mk("1".repeat(40), 2); // same sha twice: not yet
    assert.deepEqual(chronic(db, { now }), []);
    mk("2".repeat(40), 3);
    const c = chronic(db, { now });
    assert.equal(c.length, 1); assert.equal(c[0].n, 3); assert.equal(c[0].shas, 2);
    mk("3".repeat(40), 20, "old"); mk("4".repeat(40), 21, "old"); mk("5".repeat(40), 22, "old"); // outside 14 days
    assert.equal(chronic(db, { now }).length, 1);
    new DatabaseSync(db).exec("UPDATE findings SET status='fixed'");
    assert.deepEqual(chronic(db, { now }), []);
    assert.deepEqual(chronic(undefined, { now }), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("findings.mjs list/clusters take --kind and --since", () => {
  const d = tmp();
  try {
    const db = join(d, "f.sqlite");
    recordFindings(db, buildRows(report()));
    const env = { ...process.env, HBC2JS_FINDINGS_DB: db };
    const run = (...a: string[]) => spawnSync(process.execPath, [join(root, "tools", "findings.mjs"), ...a], { env, encoding: "utf8" });
    assert.equal(run("add", "--source", "fuzz", "--cluster", "other:1", "--summary", "s").status, 0);
    const l = run("list", "--kind", "infra").stdout.trim().split("\n");
    assert.equal(l.length, 2);
    const c = run("clusters", "--kind", "infra", "--since", "14").stdout;
    assert.match(c, /infra:load-flaky:/); assert.doesNotMatch(c, /other:1/); assert.match(c, /1 shas/);
    new DatabaseSync(db).exec("UPDATE findings SET ts = datetime('now', '-30 days')");
    assert.equal(run("list", "--since", "14").stdout.trim(), "");
    assert.match(run("list", "--since", "60").stdout, /infra/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("buildRows: the runner's own report shape (verdict: rerun-passed-unexplained, no outcome field) is recorded", () => {
  const rows = buildRows({ sha: "b".repeat(40), runId: "r2", load: [], failures: [
    { file: "tests/gate/x/d.test.ts", title: "no load", verdict: "rerun-passed-unexplained", classes: ["runner-timeout"], attempts: [{ durationMs: 600000 }, { durationMs: 800 }] },
  ] });
  assert.equal(rows.length, 1);
  assert.match(rows[0].cluster, /^infra:rerun-unexplained:tests\/gate\/x\/d\.test\.ts:/);
  assert.equal(JSON.parse(rows[0].detail).outcome, "rerun-passed-unexplained");
});
