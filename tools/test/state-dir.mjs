// Where tools/run-tests.mjs keeps run dirs and gate reports, and how old ones are pruned
// (spec-test-speed §3.6.1; L1 review findings 8, 9).
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * HBC2JS_STATE_DIR if set; else <git-common-dir>/hbc2js-state, which is per clone, shared by all
 * its worktrees, invisible to git status and inside the clone (nothing in $HOME); else, outside a
 * git checkout, ${XDG_STATE_HOME:-~/.local/state}/hbc2js. `gitCommonDir` is `git rev-parse
 * --git-common-dir` output (may be relative to cwd) or null.
 */
export function defaultStateDir({ env, cwd, gitCommonDir, home }) {
  if (env.HBC2JS_STATE_DIR) return env.HBC2JS_STATE_DIR;
  if (gitCommonDir) return join(resolve(cwd, gitCommonDir), "hbc2js-state");
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "hbc2js");
}

/** The state dir every runner layer uses (L1 runs/reports, L2 calib/baselines, L4 admission):
 *  defaultStateDir with `git rev-parse --git-common-dir` run in `cwd`. */
export function stateDirFor(env = process.env, cwd = process.cwd()) {
  const g = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8", timeout: 10_000 });
  return defaultStateDir({ env, cwd, gitCommonDir: g.status === 0 ? g.stdout.trim() : null, home: homedir() });
}

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/**
 * Remove entries of `root` (run dirs `<sha>-<ts>-<pid>`, reports `<sha>-<ts>-<pid>.json`) whose
 * mtime is older than maxAgeMs, except one whose trailing pid is still alive (a long-running gate).
 * Pruning by age, not count: many concurrent runs must never delete a live run's dir.
 */
export function pruneByAge(root, { maxAgeMs, now = Date.now(), isAlive = pidAlive }) {
  let names;
  try { names = readdirSync(root); } catch { return []; }
  const removed = [];
  for (const n of names) {
    const p = join(root, n);
    try {
      if (now - statSync(p).mtimeMs <= maxAgeMs) continue;
      const m = /-(\d+)(?:\.json)?$/.exec(n);
      if (m && isAlive(Number(m[1]))) continue;
      rmSync(p, { recursive: true, force: true });
      removed.push(n);
    } catch { /* raced with another pruner */ }
  }
  return removed;
}
