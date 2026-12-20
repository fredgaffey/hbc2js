// A wedged child process (e.g. a hermesc blocked on stdin) once hung the gate for 43 minutes.
// Guards: every test entry point preloads the default-timeout shim and sets --test-timeout, and
// the shim really kills a hung synchronous child.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const root = repoRoot();
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };

test("every package.json script that runs node --test preloads the timeout shim and sets --test-timeout", () => {
  const offenders: string[] = [];
  for (const [name, cmd] of Object.entries(pkg.scripts)) {
    for (const part of cmd.split("&&")) {
      if (!/node\s+(?:\S+\s+)*--test\b/.test(part)) continue;
      if (!part.includes("--import ./tools/test/default-timeouts.mjs") || !/--test-timeout=\d+/.test(part)) offenders.push(`${name}: ${part.trim().slice(0, 60)}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("tools/run-tests.mjs passes the shim and --test-timeout to node --test", () => {
  const src = readFileSync(join(root, "tools", "run-tests.mjs"), "utf8");
  assert.match(src, /tools\/test\/preload\.mjs/);
  assert.match(src, /--test-timeout=/);
});

// spec-test-speed §3.6.1: an INJECTED timeout throws ChildTimeoutError (cause: the ETIMEDOUT),
// so a killed child can never pass for a silent {status: null} that a test swallows.
test("the shim kills a synchronous child that has no explicit timeout and throws ChildTimeoutError", () => {
  const code = `import { spawnSync, execFileSync } from "node:child_process";
    const t = (f) => { try { f(); return "none"; } catch (e) { return [e.name, e.code, e.cause?.code].join("/"); } };
    const a = t(() => spawnSync("sleep", ["30"]));
    const b = t(() => execFileSync("sleep", ["30"]));
    console.log(JSON.stringify({ a, b }));`;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--import", join(root, "tools", "test", "default-timeouts.mjs"), "--input-type=module", "-e", code], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, HBC2JS_SYNC_CHILD_TIMEOUT_MS: "400" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { a: "ChildTimeoutError/ERR_HBC2JS_CHILD_TIMEOUT/ETIMEDOUT", b: "ChildTimeoutError/ERR_HBC2JS_CHILD_TIMEOUT/ETIMEDOUT" });
  assert.ok(Date.now() - t0 < 20_000);
});

test("an explicit timeout is respected", () => {
  const code = `import { spawnSync } from "node:child_process";
    const a = spawnSync("sleep", ["30"], { timeout: 300, killSignal: "SIGTERM" }); console.log(a.signal);`;
  const r = spawnSync(process.execPath, ["--import", join(root, "tools", "test", "default-timeouts.mjs"), "--input-type=module", "-e", code], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, HBC2JS_SYNC_CHILD_TIMEOUT_MS: "5000" },
  });
  assert.equal(r.stdout.trim(), "SIGTERM");
});

test("T-rerun-8: an explicit timeout keeps the plain return value and records nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ct-"));
  try {
    const code = `import { spawnSync } from "node:child_process";
      const a = spawnSync("sleep", ["30"], { timeout: 300 }); console.log(JSON.stringify({ e: a.error?.code, sig: a.signal, st: a.status }));`;
    const r = spawnSync(process.execPath, ["--import", join(root, "tools", "test", "preload.mjs"), "--input-type=module", "-e", code], {
      encoding: "utf8", timeout: 30_000, env: { ...process.env, HBC2JS_SYNC_CHILD_TIMEOUT_MS: "5000", HBC2JS_RUN_DIR: dir },
    });
    assert.deepEqual(JSON.parse(r.stdout), { e: "ETIMEDOUT", sig: "SIGTERM", st: null });
    assert.equal(existsSync(join(dir, "child-timeouts.jsonl")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an injected child timeout is recorded against the exact running test (describe, it, t.test, default export)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ct-"));
  try {
    const file = join(dir, "ctx.test.mjs");
    writeFileSync(file, `import nodeTest, { describe, it, test } from "node:test";
      import { spawnSync } from "node:child_process";
      const kill = () => { try { spawnSync("sleep", ["30"]); } catch {} };
      describe("suite", () => { it("leaf", () => kill()); });
      test("top", async (t) => { await t.test("sub", async () => { await new Promise((r) => setTimeout(r, 5)); kill(); }); });
      test("plain", () => {});
      nodeTest("default export", (_t, done) => { kill(); done(); });`);
    const env: NodeJS.ProcessEnv = { ...process.env, HBC2JS_SYNC_CHILD_TIMEOUT_MS: "300", HBC2JS_RUN_DIR: dir };
    delete env["NODE_TEST_CONTEXT"];
    const r = spawnSync(process.execPath, ["--import", join(root, "tools", "test", "preload.mjs"), "--test", "--test-reporter=tap", file], { encoding: "utf8", timeout: 60_000, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /# pass 5\n/); // done-callback arity preserved
    const recs = readFileSync(join(dir, "child-timeouts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { file: string; path: string[]; argv0: string; timeoutMs: number });
    assert.deepEqual(recs.map((x) => x.path), [["suite", "leaf"], ["top", "sub"], ["default export"]]);
    assert.ok(recs.every((x) => x.file === file && x.argv0 === "sleep" && x.timeoutMs === 300));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
