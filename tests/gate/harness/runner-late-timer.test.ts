import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runProgram } from "../../../src/harness/runner.ts";

function withProgram(source: string, run: (file: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-runner-"));
  const file = join(dir, "p.js");
  writeFileSync(file, source);
  return run(file).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("a child that finished while the parent was busy is not a timeout", () =>
  withProgram('print("done");', async (file) => {
    const pending = runProgram(file, { timeout: 2000 });
    const until = Date.now() + 5000;
    while (Date.now() < until);
    const r = await pending;
    assert.equal(r.timedOut, false);
    assert.equal(r.records.some((x) => x.k === "limit"), false);
  }));

test("a child that hangs is still a timeout", () =>
  withProgram("setInterval(() => {}, 1000); while (true);", async (file) => {
    const r = await runProgram(file, { timeout: 1000, syncTimeout: 60000 } as Parameters<typeof runProgram>[1]);
    assert.equal(r.timedOut, true);
    assert.equal(r.records.at(-1)?.k, "limit");
  }));
