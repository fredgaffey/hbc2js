// T-rerun-6 fixture: six eligible failures (more than HBC2JS_RERUN_MAX=5).
import { test } from "node:test";
for (let i = 0; i < 6; i++) test(`six ${i}`, { timeout: 100 }, () => new Promise((r) => setTimeout(r, 1000)));
