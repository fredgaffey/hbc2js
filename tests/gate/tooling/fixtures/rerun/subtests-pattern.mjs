// A timed-out subtest inside a top-level test / suite whose title the rerun pattern matches: the
// subtests must run again under --test-name-pattern (node 22 and 24 alike) for load-flaky.
import { describe, it, test } from "node:test";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slowOnce = async () => { if (process.env.HBC2JS_RERUN !== "1") await sleep(1500); };
test("parent of slow subtest", async (t) => { await t.test("slow subtest", { timeout: 500 }, slowOnce); });
describe("suite of slow leaf", () => { it("slow leaf in suite", { timeout: 500 }, slowOnce); });
