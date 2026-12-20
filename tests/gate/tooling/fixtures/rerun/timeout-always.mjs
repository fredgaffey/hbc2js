// T-rerun-3 fixture: times out on both runs.
import { test } from "node:test";
test("slow forever", { timeout: 500 }, () => new Promise((r) => setTimeout(r, 3000)));
