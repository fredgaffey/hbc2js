// spec-test-speed §3.6.1 (L1 review findings 8, 9): where run-tests keeps its state, and pruning
// old run dirs by age (never a live run's dir) instead of by count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../support/paths.ts";

const mod = (await import(pathToFileURL(join(repoRoot(), "tools", "test", "state-dir.mjs")).href)) as {
  defaultStateDir(o: { env: Record<string, string | undefined>; cwd: string; gitCommonDir: string | null; home: string }): string;
  pruneByAge(root: string, o: { maxAgeMs: number; now: number; isAlive?: (pid: number) => boolean }): string[];
};

test("defaultStateDir: HBC2JS_STATE_DIR, else <git-common-dir>/hbc2js-state (per clone, shared by worktrees), else XDG", () => {
  const home = "/home/u";
  assert.equal(mod.defaultStateDir({ env: { HBC2JS_STATE_DIR: "/s" }, cwd: "/r/wt/a", gitCommonDir: "/r/.git", home }), "/s");
  assert.equal(mod.defaultStateDir({ env: {}, cwd: "/r/wt/a", gitCommonDir: "/r/.git", home }), "/r/.git/hbc2js-state");
  assert.equal(mod.defaultStateDir({ env: {}, cwd: "/r", gitCommonDir: ".git", home }), "/r/.git/hbc2js-state"); // relative output
  assert.equal(mod.defaultStateDir({ env: { XDG_STATE_HOME: "/x" }, cwd: "/r", gitCommonDir: null, home }), "/x/hbc2js");
  assert.equal(mod.defaultStateDir({ env: {}, cwd: "/r", gitCommonDir: null, home }), "/home/u/.local/state/hbc2js");
});

test("pruneByAge: removes entries older than the cap, keeps young ones and any whose -<pid> is alive", () => {
  const root = mkdtempSync(join(tmpdir(), "hbc2js-prune-"));
  try {
    const now = Date.now();
    const mk = (name: string, ageMs: number, dir = true) => {
      const p = join(root, name);
      if (dir) mkdirSync(p); else writeFileSync(p, "{}");
      const t = (now - ageMs) / 1000;
      utimesSync(p, t, t);
    };
    const day = 24 * 3600_000;
    mk("abc-20261201T000000-111", 2 * day);          // old, dead pid
    mk("abc-20261201T000000-222", 2 * day);          // old, live pid (a 2-day gate is still running)
    mk("abc-20261214T000000-333", 3600_000);         // young
    mk("abc-20261201T000000-444.json", 2 * day, false); // old report file
    for (let i = 0; i < 30; i++) mk(`young-${i}-${1000 + i}`, 60_000); // many concurrent young runs: none pruned
    const removed = mod.pruneByAge(root, { maxAgeMs: day, now, isAlive: (pid) => pid === 222 });
    assert.deepEqual(removed.sort(), ["abc-20261201T000000-111", "abc-20261201T000000-444.json"]);
    assert.equal(readdirSync(root).length, 32);
    assert.deepEqual(mod.pruneByAge(join(root, "missing"), { maxAgeMs: day, now }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Orchestrator decision 2026-12-14: one state dir for every runner layer (L1 runs/reports, L2
// calib/baselines, L4 admission records), and no committed default for the governor's slots file.
test("every layer resolves the same state dir: calib.mjs's stateDirFromEnv is <git-common-dir>/hbc2js-state", async () => {
  const root = repoRoot();
  const calib = (await import(pathToFileURL(join(root, "tools", "test", "calib.mjs")).href)) as { stateDirFromEnv(env?: Record<string, string | undefined>): string };
  const sd = (await import(pathToFileURL(join(root, "tools", "test", "state-dir.mjs")).href)) as { stateDirFor(env?: Record<string, string | undefined>, cwd?: string): string };
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8", timeout: 10_000 }).trim();
  const want = resolve(root, common, "hbc2js-state");
  assert.equal(sd.stateDirFor({}, root), want);
  assert.equal(calib.stateDirFromEnv({}), sd.stateDirFor({}, process.cwd()));
  assert.equal(calib.stateDirFromEnv({ HBC2JS_STATE_DIR: "/s" }), "/s");
});

test("no committed default path for the governor's slots file: HBC2JS_SLOTS_FILE must be set explicitly", () => {
  const root = repoRoot();
  for (const f of ["tools/run-tests.mjs", "tools/test/admit.mjs", "tools/test/rerun-verdict.mjs", "tools/test/calib.mjs", "tools/test/budgets.mjs", "tools/test/preload.mjs"]) {
    const src = readFileSync(join(root, f), "utf8");
    assert.doesNotMatch(src, /["']wt["']\s*,\s*["']slots\.json["']|wt\/slots\.json/, f);
    assert.doesNotMatch(src, /HBC2JS_SLOTS_FILE\s*(\|\||\?\?)/, `${f}: HBC2JS_SLOTS_FILE has a fallback`);
  }
});
