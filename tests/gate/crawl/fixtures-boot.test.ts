// Crawler plan T09: the synthetic S-fixtures boot under the B2 boot path and
// their UI ops show up as recorded ui.view / ui.commit records. Mutants each
// differ in exactly one observable behaviour (documented in the app files).
// T10 adds net-list, signed-in, auth-gate: the B2 host records native-module calls by name only (no
// args), and counts ui.* against firstNative, so these tests lift the cap and assert call sequences.
// Today's stub never answers a request or a store read; the fixture driver plays the answering host
// (respond:/reply: steps) so both branches are exercised; lane D answers for real.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { requireOracles } from "../../support/tiers.ts";
import { crawlFixtureSource } from "../../support/crawl-fixtures.ts";
import type { CrawlArch } from "../../support/crawl-fixtures.ts";
import { installGlobalEvidence, RN_CORE_PRESENT } from "../../../src/harness/native-manifest.ts";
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

// T10: net-list, signed-in, auth-gate. Natives manifest as the crawl would
// derive it: RN core + the stores, MMKV's installGlobals from source evidence.
function rec(name: string, arch: CrawlArch, mutant?: string, drive?: readonly string[]): { calls: CallRecord[]; views: string[]; commits: string[] } {
  const src = crawlFixtureSource(name, arch, mutant, drive);
  const natives = { schema: "boot-native/1" as const, present: { ...RN_CORE_PRESENT, RNCAsyncStorage: {}, MMKV: {} }, installGlobals: installGlobalEvidence(src) };
  const r = bootTrace(src, { seed: 0, firstNative: 100000, natives, run: { horizonMs: 1000 } });
  assert.equal(r.ran, true, r.why ?? "");
  assert.equal(r.bootError, null, JSON.stringify(r.bootError));
  assert.deepEqual(r.trace.records.filter((x) => x.k === "err"), [], "no run-phase errors");
  const calls = r.trace.records.filter((x): x is CallRecord => x.k === "call");
  return {
    calls,
    views: calls.filter((c) => c.fn === "ui.view").map((c) => String(c.args[0])),
    commits: calls.filter((c) => c.fn === "ui.commit").map((c) => String(c.args[0])),
  };
}
const SIDE = /Networking\.sendRequest|RNCAsyncStorage\.multi(Get|Set)|MMKV\.install|(get|set)StringMMKV\(\)/;
const side = (c: CallRecord[]): string[] => c.filter((x) => SIDE.test(x.fn)).map((x) => x.fn.replace("nativeModule.", "").replace("Networking.", "").replace("RNCAsyncStorage.", "").replace("MMKV.", "").replace("()", ""));
const rep = (v: string[], n: number): string[] => Array.from({ length: n }, () => v).flat();
const BOX = ["RCTView", "RCTText", "RCTRawText"];
const NET = ["RCTView", "RCTText", "RCTRawText", "RCTText", "RCTRawText", "RCTView", "RCTText", "RCTRawText"];
const NET_NO_MORE = NET.slice(0, 5);
const FORM = ["RCTView", "RCTText", "RCTRawText", "AndroidTextInput", "AndroidTextInput", "RCTView", "RCTText", "RCTRawText"];
const VALID = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJoYmMyanMtdXNlci0xIiwiZXhwIjo0MTAyNDQ0ODAwfQ.";
const EXPIRED = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJoYmMyanMtdXNlci0xIiwiZXhwIjoxMDAwMDAwMDAwfQ.";

for (const arch of ["paper", "fabric"] as const) {
  const commit = arch === "paper" ? "setChildren" : "completeRoot";

  test(`crawl fixture net-list (${arch}): mount fetch and "more" are recorded sendRequest calls`, (t) => {
    if (!vmOrSkip(t)) return;
    const r = rec("net-list", arch);
    assert.deepEqual(side(r.calls), ["sendRequest", "sendRequest"]);
    assert.deepEqual(r.views, rep(NET, 3));
    assert.deepEqual(r.commits, [commit, commit, commit]);
  });

  test(`crawl fixture signed-in (${arch}): empty token read -> form -> POST -> token stored -> home`, (t) => {
    if (!vmOrSkip(t)) return;
    const r = rec("signed-in", arch);
    assert.deepEqual(side(r.calls), ["multiGet", "sendRequest", "multiSet"]);
    assert.deepEqual(r.views, [...BOX, ...rep(FORM, 3), ...BOX]);
    assert.equal(r.commits.length, 5);
  });

  test(`crawl fixture auth-gate (${arch}): empty session read -> form -> login -> JWT exp ok -> session written`, (t) => {
    if (!vmOrSkip(t)) return;
    const r = rec("auth-gate", arch);
    assert.deepEqual(side(r.calls), ["install", "getStringMMKV", "sendRequest", "setStringMMKV"]);
    assert.deepEqual(r.views, [...rep(FORM, 3), ...BOX]);
    assert.equal(r.commits.length, 4);
  });
}

test("crawl auth-gate (paper): an expired JWT is rejected client-side, a valid one accepted", (t) => {
  if (!vmOrSkip(t)) return;
  const steps = (tok: string): string[] => ["type:email:a@b.c", "type:password:pw", "press:submit", `respond:200:{"token":"${tok}"}`];
  const ok = rec("auth-gate", "paper", undefined, steps(VALID));
  const stale = rec("auth-gate", "paper", undefined, steps(EXPIRED));
  assert.deepEqual(side(ok.calls), ["install", "getStringMMKV", "sendRequest", "setStringMMKV"]);
  assert.deepEqual(side(stale.calls), ["install", "getStringMMKV", "sendRequest"]);
});

test("crawl net-list/signed-in/auth-gate mutants (paper): each differs from its base in exactly one observable", (t) => {
  if (!vmOrSkip(t)) return;
  const extra = rec("net-list", "paper", "extra-fetch");
  assert.deepEqual(side(extra.calls), ["sendRequest", "sendRequest", "sendRequest"]);
  assert.deepEqual(extra.views, rep(NET, 3));
  const noMore = rec("net-list", "paper", "no-more");
  assert.deepEqual(side(noMore.calls), ["sendRequest"]);
  assert.deepEqual(noMore.views, rep(NET_NO_MORE, 2));
  const dbl = rec("signed-in", "paper", "double-post");
  assert.deepEqual(side(dbl.calls), ["multiGet", "sendRequest", "sendRequest", "multiSet"]);
  assert.deepEqual(dbl.views, [...BOX, ...rep(FORM, 3), ...BOX]);
  const noStore = rec("signed-in", "paper", "no-store");
  assert.deepEqual(side(noStore.calls), ["multiGet", "sendRequest"]);
  const alwaysExpired = rec("auth-gate", "paper", "always-expired");
  assert.deepEqual(side(alwaysExpired.calls), ["install", "getStringMMKV", "sendRequest"]);
  assert.deepEqual(alwaysExpired.views, [...rep(FORM, 3), ...BOX]);
  const skip = rec("auth-gate", "paper", "skip-boot-read");
  assert.deepEqual(side(skip.calls), ["sendRequest", "install", "setStringMMKV"]);
});
