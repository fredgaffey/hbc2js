// tests/support/decompiled.ts contract (test-speed audit 2026-12-14): the
// shared decompile cache returns exactly what a direct `decompile()` returns,
// whatever `moduleName` the caller passes (the key normalises it), and a
// process that finds another one computing the same key waits for its entry
// instead of computing it again (single-flight), breaking a dead holder's lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { repoRoot } from "../../support/paths.ts";
import { decompile, type DecompileOptions, type DecompileResult } from "../../../src/decompile.ts";

// Every test below runs against its own empty cache directory.
process.env["TMPDIR"] = mkdtempSync(join(tmpdir(), "hbc2js-cache-test-"));
const { cachedDecompile, cacheInternals } = await import("../../support/decompiled.ts");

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

test.after(() => rmSync(process.env["TMPDIR"]!, { recursive: true, force: true }));
