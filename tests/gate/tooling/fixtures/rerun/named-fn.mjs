// The title comes from the function name: the preload's body wrapper must keep it.
import { test } from "node:test";
test({ timeout: 500 }, async function namedSlowOnce() {
  if (process.env.HBC2JS_RERUN !== "1") await new Promise((r) => setTimeout(r, 1500));
});
