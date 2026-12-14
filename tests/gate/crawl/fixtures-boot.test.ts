// Crawler plan T09: the synthetic S-fixtures boot under the B2 boot path and
// their UI ops show up as recorded ui.view / ui.commit records. Mutants each
// differ in exactly one observable behaviour (documented in the app files).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { requireOracles } from "../../support/tiers.ts";
import { crawlFixtureSource } from "../../support/crawl-fixtures.ts";
import type { CrawlArch } from "../../support/crawl-fixtures.ts";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import { bootTrace } from "../../../src/harness/boot-equiv.ts";
import type { CallRecord } from "../../../src/harness/trace.ts";

function vmOrSkip(t: TestContext): boolean {
  if (findAllHermesVms().length > 0) return true;
  const msg = "no Hermes VM discovered";
  if (requireOracles()) throw new Error(msg);
  t.skip(msg);
  return false;
}

function ui(name: string, arch: CrawlArch, mutant?: string): { views: string[]; commits: string[]; keys: string[] } {
  const r = bootTrace(crawlFixtureSource(name, arch, mutant), { seed: 0, run: { horizonMs: 1000 } });
  assert.equal(r.ran, true, r.why ?? "");
  assert.equal(r.bootError, null, JSON.stringify(r.bootError));
  assert.equal(r.reachedEnd, true);
  const errs = r.trace.records.filter((x) => x.k === "err");
  assert.deepEqual(errs, [], "no run-phase errors");
  const calls = r.trace.records.filter((x): x is CallRecord => x.k === "call");
  return {
    views: calls.filter((c) => c.fn === "ui.view").map((c) => String(c.args[0])),
    commits: calls.filter((c) => c.fn === "ui.commit").map((c) => String(c.args[0])),
    keys: calls.filter((c) => c.fn === "registerComponent").map((c) => JSON.stringify(c.args[0])),
  };
}

const HOME = ["RCTView", "RCTText", "RCTRawText", "RCTView", "RCTText", "RCTRawText", "AndroidTextInput", "RCTText"];
const HOME_TYPED = [...HOME, "RCTRawText"];
const DETAILS = ["RCTView", "RCTText", "RCTRawText", "RCTView", "RCTText", "RCTRawText"];
const STEP = ["RCTView", "RCTText", "RCTRawText", "RCTView", "RCTText", "RCTRawText"];
const LEAF = ["RCTView", "RCTText", "RCTRawText"];

for (const arch of ["paper", "fabric"] as const) {
  const commit = arch === "paper" ? "setChildren" : "completeRoot";

  test(`crawl fixture two-screen (${arch}): ops recorded for render, type, navigate, back`, (t) => {
    if (!vmOrSkip(t)) return;
    const u = ui("two-screen", arch);
    assert.equal(u.keys.length >= 1, true);
    assert.deepEqual(u.views, [...HOME, ...HOME_TYPED, ...DETAILS, ...HOME_TYPED]);
    assert.deepEqual(u.commits, [commit, commit, commit, commit]);
  });

  test(`crawl fixture three-deep (${arch}): screen 3 reached through screen 2`, (t) => {
    if (!vmOrSkip(t)) return;
    const u = ui("three-deep", arch);
    assert.deepEqual(u.views, [...STEP, ...STEP, ...LEAF]);
    assert.deepEqual(u.commits, [commit, commit, commit]);
  });
}

test("crawl mutants (paper): each differs from its base in exactly one observable", (t) => {
  if (!vmOrSkip(t)) return;
  const extra = ui("two-screen", "paper", "extra-view");
  assert.deepEqual(extra.views, [...HOME, ...HOME_TYPED, "RCTScrollView", ...DETAILS, ...HOME_TYPED]);
  assert.equal(extra.commits.length, 4);
  const noEcho = ui("two-screen", "paper", "no-echo");
  assert.deepEqual(noEcho.views, [...HOME, ...DETAILS, ...HOME_TYPED]);
  assert.equal(noEcho.commits.length, 3);
  const dead = ui("three-deep", "paper", "dead-end");
  assert.deepEqual(dead.views, [...STEP, ...STEP]);
  assert.equal(dead.commits.length, 2);
});
