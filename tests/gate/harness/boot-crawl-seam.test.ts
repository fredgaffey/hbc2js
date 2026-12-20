// Crawler build plan DD2 / hub decision X1: the crawl delegation seam in the
// boot prelude, folded into BH3's prelude re-pin. A crawl hook table
// (`__hbcCrawlHooks`, assigned by the crawl prelude fragments at the BH3
// injection site, T17+) is asked first by runHook; the bridgeless
// `RN$registerCallableModule` trap is installed only when one is present.
// With none (plan.crawl unset, every B1/B2 run) the old path runs and the
// global stays undefined. The prelude is plain ES5 text, so these run it in
// a node:vm context with a recording `print` (no Hermes VM needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { buildPrelude } from "../../../src/harness/boot-equiv.ts";

const SLOT = "var __hbcCrawlHooks = null;";

function boot(table: string | null, after: string): { recs: Record<string, unknown>[]; out: unknown } {
  let p = buildPrelude(0, 3, false, { horizonMs: 10 }, null, false, false);
  assert.ok(p.includes(SLOT), "prelude declares the crawl hook table slot");
  if (table !== null) p = p.replace(SLOT, `var __hbcCrawlHooks = ${table};`);
  const lines: string[] = [];
  const ctx: Record<string, unknown> = { print: (s: string) => lines.push(String(s)) };
  runInNewContext(p, ctx);
  const out = runInNewContext(after, ctx);
  const recs = lines.filter((l) => l.startsWith("@@HBCBOOT@@")).map((l) => JSON.parse(l.slice("@@HBCBOOT@@".length)) as Record<string, unknown>);
  return { recs, out };
}

const TABLE = `{
  seen: [],
  callables: [],
  registerCallableModule: function (name) { this.callables.push(name); },
  runHook: function (name, p, a) {
    this.seen.push(name + "." + p);
    if (p === "createNode") return { v: { crawlNode: a[0] } };
    return null;
  },
}`;

test("crawl seam: with a crawl hook table, runHook asks it first", () => {
  const { recs, out } = boot(TABLE, `JSON.stringify(nativeFabricUIManager.createNode(7, "RCTView"))`);
  assert.equal(out, JSON.stringify({ crawlNode: 7 }));
  assert.ok(!recs.some((r) => r.fn === "ui.view"), "the stub host's own createNode arm did not run");
});

test("crawl seam: a hook answering null (not handled) falls through to the stub host", () => {
  const r2 = boot(TABLE, `var s = nativeFabricUIManager.createChildSet(1); Array.isArray(s)`);
  assert.equal(r2.out, true, "createChildSet answered by the stub host after the hook declined");
});

test("crawl seam: without a crawl hook table the old runHook path runs", () => {
  const { recs, out } = boot(null, `JSON.stringify(nativeFabricUIManager.createNode(7, "RCTView"))`);
  assert.equal(out, JSON.stringify({ __hbcNode: 7 }));
  assert.ok(recs.some((r) => r.fn === "ui.view" && JSON.stringify(r.args) === JSON.stringify(["RCTView"])));
});

test("crawl seam: RN$registerCallableModule records a registration when a crawl table is present", () => {
  const { recs, out } = boot(TABLE, `
    var made = 0;
    RN$registerCallableModule("RCTEventEmitter", function () { made++; return { receiveEvent: function () {} }; });
    JSON.stringify({ made: made, typ: typeof RN$registerCallableModule });
  `);
  assert.equal(out, JSON.stringify({ made: 0, typ: "function" }), "factory stays lazy");
  assert.ok(recs.some((r) => r.k === "call" && r.fn === "host.registerCallableModule" && JSON.stringify(r.args) === JSON.stringify(['"RCTEventEmitter"'])), JSON.stringify(recs));
});

test("crawl seam: RN$registerCallableModule stays undefined with no crawl table (B1/B2 inert)", () => {
  const { out } = boot(null, `typeof RN$registerCallableModule`);
  assert.equal(out, "undefined");
});
