// tests/support/decompiled.ts contract (test-speed audit 2026-12-14): the
// shared decompile cache returns exactly what a direct `decompile()` returns,
// whatever `moduleName` the caller passes (the key normalises it), and a
// process that finds another one computing the same key waits for its entry
// instead of computing it again (single-flight), breaking a dead holder's lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { repoRoot } from "../../support/paths.ts";
import { decompile, type DecompileOptions, type DecompileResult } from "../../../src/decompile.ts";

// Every test below runs against its own empty cache directory.
process.env["TMPDIR"] = mkdtempSync(join(tmpdir(), "hbc2js-cache-test-"));
const { cachedDecompile, cachedSplitProject, cacheInternals } = await import("../../support/decompiled.ts");

const fixture = (name: string, file: string): Uint8Array => new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", name, file)));
const comparable = (r: DecompileResult): unknown => ({ code: r.code, helpersUsed: r.helpersUsed, diagnostics: r.diagnostics, forcedOpcodeTable: r.forcedOpcodeTable, decompileDiagnostics: r.decompileDiagnostics });

test("cachedDecompile == decompile for every moduleName shape, cold and warm, sharing one entry", () => {
  const bytes = fixture("01-if-else-chain", "v94.hbc");
  const names: (string | undefined)[] = ["01", "x", "01-if-else-chain", "/abs/path/v94.hbc", undefined, "has space", "a\nb"];
  for (const name of names) {
    const opts: DecompileOptions = { resolveV98Ambiguity: true, ...(name === undefined ? {} : { moduleName: name }) };
    const direct = decompile(bytes, opts);
    assert.deepEqual(comparable(cachedDecompile(bytes, opts)), comparable(direct), `first call, moduleName ${JSON.stringify(name)}`);
    assert.deepEqual(comparable(cachedDecompile(bytes, opts)), comparable(direct), `second call, moduleName ${JSON.stringify(name)}`);
    assert.ok(cachedDecompile(bytes, opts).module.functions.length > 0);
  }
  // The five plain names share one entry; the two others are keyed exactly.
  const key = cacheInternals.decompileKey(bytes, { resolveV98Ambiguity: true });
  assert.ok(existsSync(join(cacheInternals.dir(), `${key}.v8`)));
  assert.ok(!existsSync(join(cacheInternals.dir(), `${key}.lock`)), "the lock is released");
});

test("single-flight: a live holder's lock makes the caller wait for its entry, not compute", async () => {
  const bytes = fixture("02-while-loop", "v94.hbc");
  const key = cacheInternals.decompileKey(bytes);
  const dir = cacheInternals.dir();
  const staged = join(dir, "staged.v8");
  writeFileSync(staged, serialize({ code: `// written by the holder for ${cacheInternals.sentinel}\n`, helpersUsed: [], diagnostics: [], forcedOpcodeTable: false, decompileDiagnostics: 0 }));
  const entry = join(dir, `${key}.v8`);
  const lock = join(dir, `${key}.lock`);
  const holder = spawn(process.execPath, ["-e", `setTimeout(() => { const fs = require("node:fs"); fs.renameSync(${JSON.stringify(staged)}, ${JSON.stringify(entry)}); fs.unlinkSync(${JSON.stringify(lock)}); }, 700);`], { stdio: "ignore" });
  writeFileSync(lock, String(holder.pid));
  const exited = new Promise((resolve) => holder.on("exit", resolve));
  const r = cachedDecompile(bytes, { moduleName: "waiter" });
  assert.equal(r.code, "// written by the holder for waiter\n");
  await exited;
});

test("single-flight: a lock whose holder pid is gone is broken and the caller computes", () => {
  const bytes = fixture("03-do-while-loop", "v94.hbc");
  const key = cacheInternals.decompileKey(bytes);
  const lock = join(cacheInternals.dir(), `${key}.lock`);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(lock, String(dead));
  assert.deepEqual(comparable(cachedDecompile(bytes, { moduleName: "m" })), comparable(decompile(bytes, { moduleName: "m" })));
  assert.ok(!existsSync(lock));
});

// Mutation-testing additions (manual, 14 Dec).
test("stale locks: older than 30 min is broken even with a live pid; pid-less is broken only past 30 s", () => {
  const bytes = fixture("04-for-loop-basic", "v94.hbc");
  let lock = "";
  const useKey = (o: DecompileOptions): void => { lock = join(cacheInternals.dir(), `${cacheInternals.decompileKey(bytes, o)}.lock`); };
  const age = (secs: number) => { const t = (Date.now() - secs * 1000) / 1000; utimesSync(lock, t, t); };
  useKey({ resolveV98Ambiguity: true });
  writeFileSync(lock, String(process.pid)); // live holder, but a 31-minute-old lock
  age(31 * 60);
  assert.ok(cachedDecompile(bytes, { moduleName: "m", resolveV98Ambiguity: true }).code.length > 0);
  assert.ok(!existsSync(lock));
  // A fresh pid-less lock (holder between create and write) is waited on until it goes away.
  useKey({ resolveV98Ambiguity: false });
  writeFileSync(lock, "");
  const helper = spawn(process.execPath, ["-e", `setTimeout(() => { try { require("node:fs").unlinkSync(${JSON.stringify(lock)}); } catch {} }, 600);`], { stdio: "ignore" });
  const t0 = Date.now();
  cachedDecompile(bytes, { moduleName: "m2", resolveV98Ambiguity: false });
  assert.ok(Date.now() - t0 >= 400, "waited for the fresh pid-less lock");
  helper.kill();
  // An old pid-less lock is broken at once.
  useKey({ strictEnv: false } as DecompileOptions);
  writeFileSync(lock, "");
  age(120);
  assert.ok(cachedDecompile(bytes, { moduleName: "m3", strictEnv: false } as DecompileOptions).code.length > 0);
  assert.ok(!existsSync(lock));
});

test("cache keys: option key order does not matter; split options are part of the split key", () => {
  const bytes = fixture("01-if-else-chain", "v94.hbc");
  const a = cacheInternals.decompileKey(bytes, { resolveV98Ambiguity: true, strictEnv: false } as DecompileOptions);
  const b = cacheInternals.decompileKey(bytes, { strictEnv: false, resolveV98Ambiguity: true } as DecompileOptions);
  assert.equal(a, b);
  const before = readdirSync(cacheInternals.dir()).filter((n) => n.endsWith(".v8")).length;
  const plain = cachedSplitProject(bytes, {});
  const withPasses = cachedSplitProject(bytes, { passes: {} });
  const after = readdirSync(cacheInternals.dir()).filter((n) => n.endsWith(".v8")).length;
  assert.equal(after - before, 2, "two option sets, two entries");
  assert.ok(plain.files.size > 0 && withPasses.files.size > 0);
});

test.after(() => rmSync(process.env["TMPDIR"]!, { recursive: true, force: true }));
