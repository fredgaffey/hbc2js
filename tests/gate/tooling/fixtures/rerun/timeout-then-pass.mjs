// T-rerun-2 fixture: times out on the first run, passes on the rerun.
import { test } from "node:test";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test("slow once", { timeout: 500 }, async () => { if (process.env.HBC2JS_RERUN !== "1") await sleep(3000); });
test("always fine", () => {});
