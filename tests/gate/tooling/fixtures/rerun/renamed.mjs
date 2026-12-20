// T-rerun-5 fixture: the title changes between runs, so the rerun pattern matches nothing.
import { test } from "node:test";
test(process.env.HBC2JS_RERUN === "1" ? "renamed b" : "renamed a", { timeout: 500 }, async () => {
  if (process.env.HBC2JS_RERUN !== "1") await new Promise((r) => setTimeout(r, 3000));
});
