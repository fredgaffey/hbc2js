// A subtest times out on the first run and is skipped on the rerun (a missing cache, a conditional
// skip): its parent passes on the rerun, but the failing leaf never ran again.
import { test } from "node:test";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test("parent with skipped leaf", async (t) => {
  await t.test("slow leaf", { timeout: 500, skip: process.env.HBC2JS_RERUN === "1" }, async () => { await sleep(1500); });
});
