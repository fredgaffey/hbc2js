// Run a command with a hard wall-clock limit that kills its WHOLE process tree.
// Why: spawnSync's `timeout` only kills the direct child; a grandchild (e.g. the
// ui-server Playwright starts) keeps the stdio pipes open, so spawnSync never returns
// and --test-timeout cannot fire (a blocked event loop). Here the child leads its own
// process group, and on timeout we SIGKILL the group.
import { spawn } from "node:child_process";

export const TIMED_OUT_STATUS = 124;

/** @returns {Promise<{status:number, timedOut:boolean, stdout:string}>} */
export function runGuarded(cmd, args, { env, cwd, timeoutMs, capture = false, label = cmd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd, env: { ...process.env, ...env }, detached: process.platform !== "win32",
      stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    });
    let out = "", timedOut = false, done = false;
    const killTree = () => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    };
    if (capture) for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += d; });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      process.stderr.write(`\n[run-guarded] ${label} exceeded ${timeoutMs} ms; killing its process tree\n`);
      killTree();
    }, timeoutMs) : undefined;
    const fwd = (sig) => () => { killTree(); process.exit(128 + (sig === "SIGINT" ? 2 : 15)); };
    const onInt = fwd("SIGINT"), onTerm = fwd("SIGTERM");
    process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
    const finish = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.off("SIGINT", onInt); process.off("SIGTERM", onTerm);
      killTree(); // reap stragglers (orphaned servers) even on a normal exit
      resolve({ status: timedOut ? TIMED_OUT_STATUS : status, timedOut, stdout: out });
    };
    child.on("error", () => finish(1));
    child.on("exit", (code, sig) => finish(code ?? (sig ? 1 : 1)));
  });
}
