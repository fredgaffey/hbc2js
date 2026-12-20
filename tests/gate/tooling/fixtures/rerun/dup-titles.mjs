// Duplicate top-level titles from a loop: #1 always times out, #2 always passes. The rerun's
// --test-name-pattern matches both; the passing #2 must not launder #1.
import { test } from "node:test";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const v of [1, 2]) test("dup in loop", { timeout: 500 }, async () => { if (v === 1) await sleep(1500); });
