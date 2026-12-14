// Child-process driver for export-cache.test.ts: runs `cachedExport` with a fake
// slow export command (a node one-liner that records each invocation in a
// counter file, sleeps, then writes out/EXPORT.json). Launched with the preload
// (tools/test/default-timeouts.mjs) and a small HBC2JS_SYNC_CHILD_TIMEOUT_MS so
// a scaled-down "180 s default" is in force. argv[2] = JSON options.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedExport } from "./export-cache.ts";

const o = JSON.parse(process.argv[2] as string) as { root: string; counter: string; sleepMs: number; timeoutMs: number };
const out = mkdtempSync(join(tmpdir(), "hbc2js-export-cache-test-out-"));
const fake = `const fs=require("node:fs");fs.appendFileSync(process.argv[1],process.pid+"\\n");` +
  `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(process.argv[2]));` +
  `fs.writeFileSync(require("node:path").join(process.argv[3],"EXPORT.json"),"{}");console.log("exported to "+process.argv[3]);`;
try {
  const run = cachedExport({
    root: o.root, out, label: "fake-bundle.hbc", file: process.execPath,
    args: ["-e", fake, o.counter, String(o.sleepMs), out], timeoutMs: o.timeoutMs, lockPollMs: 50,
  });
  readFileSync(join(out, "EXPORT.json"));
  process.stdout.write(JSON.stringify({ status: run.status, stdoutHasOut: run.stdout.includes(out) }));
} catch (e) {
  process.stdout.write(JSON.stringify({ error: (e as Error).message }));
}
