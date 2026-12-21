// Landing plan boothost, BH0: sentinel pins for the stub-host refactor
// (design boothost-C §6 step 1). Pure: no Hermes VM, no hermesc.
//  (a) the assembled prelude / boot source bytes for a fixed option matrix;
//  (b) the derived native manifest for every frozen bundle-shaped input
//      (tests/golden/stubhost/manifest-inputs.json) and a set of overrides,
//      plus the device-answer tables the prelude serialises.
// Every refactor step of the series must keep (b) identical; (a) may move
// only at the single-injection-site step (BH3), re-recorded there once.
// Regenerate (orchestrator's call, golden policy): HBC2JS_UPDATE_STUBHOST=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { buildBootSource, buildPrelude } from "../../../src/harness/boot-equiv.ts";
import { deriveNativeManifest, PROMISE_METHODS, RN_CORE_ABSENT, RN_CORE_PRESENT, SYNC_METHODS, type NativeOverride } from "../../../src/harness/native-manifest.ts";

const DIR = new URL("../../golden/stubhost/", import.meta.url);
const UPDATE = process.env.HBC2JS_UPDATE_STUBHOST === "1";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);
const { inputs } = JSON.parse(readFileSync(new URL("manifest-inputs.json", DIR), "utf8")) as { inputs: { id: string; source: string }[] };

const OVERRIDES: Record<string, NativeOverride> = {
  "absent-core": { absent: ["PlatformConstants", "ExpoModulesCore", "RNCAsyncStorage"] },
  "present-core-constants": { present: { PlatformConstants: { Version: 30 }, DeviceInfo: true } },
  "present-third-party": { present: { RNDeviceInfo: { appVersion: "9" }, ExponentConstants: true, ExpoModulesCore: { x: 1 } } },
  "expo-manifest-set": { present: { ExponentConstants: { manifest: { name: "real" } } } },
  "expo-manifest-null": { present: { ExponentConstants: { manifest: null } } },
};

function pin(file: string, actual: Record<string, unknown>): void {
  const url = new URL(file, DIR);
  if (UPDATE) { writeFileSync(url, JSON.stringify(actual, null, 1) + "\n"); return; }
  const expected = JSON.parse(readFileSync(url, "utf8")) as Record<string, unknown>;
  for (const k of new Set([...Object.keys(expected), ...Object.keys(actual)])) assert.deepEqual(actual[k], expected[k], `stub-host sentinel ${file}: ${k} moved`);
}

test("stub-host sentinel (b): derived manifests and device tables are byte-identical", () => {
  const out: Record<string, unknown> = {
    tables: sha(JSON.stringify([RN_CORE_PRESENT, RN_CORE_ABSENT, SYNC_METHODS, PROMISE_METHODS])),
  };
  const core = new Set(Object.keys(RN_CORE_PRESENT));
  const all = inputs.filter((i) => i.id.endsWith("#all"));
  const cases: [string, string, NativeOverride | undefined][] = [
    ...inputs.map((i): [string, string, undefined] => [i.id, i.source, undefined]),
    ["empty", "", undefined],
    ...Object.entries(OVERRIDES).flatMap(([k, ov]) => [["empty", ""] as const, ...all.map((i) => [i.id, i.source] as const)].map(([id, s]): [string, string, NativeOverride] => [`${id}+${k}`, s, ov])),
  ];
  for (const [id, source, ov] of cases) {
    const m = deriveNativeManifest(source, ov);
    out[id] = { hash: sha(JSON.stringify(m)), extra: Object.keys(m.present).filter((k) => !core.has(k)).join(","), jsi: m.jsiGlobals ?? null, inst: m.installGlobals ?? null, vals: m.jsiValues ?? null };
  }
  pin("manifest-snapshots.json", out);
});

test("stub-host sentinel (a): assembled prelude and boot source bytes", () => {
  const natives = deriveNativeManifest(inputs.find((i) => i.id === "native-manifest#all")!.source);
  const out: Record<string, string> = {};
  for (const n of [null, natives]) for (const seed of [0, 7]) for (const wrap of [true, false]) for (const run of [null, { horizonMs: 5000 }]) for (const webpack of [false, true]) {
    out[`natives=${n === null ? "open" : "fixed"},seed=${seed},wrap=${wrap},run=${run === null ? "none" : 5000},webpack=${webpack}`] = sha(buildPrelude(seed, 3, wrap, run, n, webpack, false));
  }
  out["throwStack"] = sha(buildPrelude(0, 3, true, null, natives, false, true));
  for (const [k, src] of Object.entries({ plain: "var a = 1;\n", unicode: "var r = /\\p{L}+/u; var s = \"\\u00e9\";\n" })) out[`boot-source:${k}`] = sha(buildBootSource(src, 7, 3, true, null, natives, false, false));
  pin("prelude-hashes.json", out);
});

// BH3 (single injection site): the native side reaches the prelude only as
// `var __hbcHost = <plan JSON>` (boot-host/index.ts hostPrelude). buildPrelude's
// own template may interpolate only run settings, TRACE_PREFIX and that section.
function templateHoles(file: string, fnHead: string): string[] {
  const src = readFileSync(new URL(`../../../src/harness/${file}`, import.meta.url), "utf8");
  const at = src.indexOf(fnHead);
  assert.ok(at >= 0, `${file}: ${fnHead} not found`);
  const body = src.slice(at, src.indexOf("\n}\n", at));
  return [...body.matchAll(/(?<!\\)\$\{([^}]*)\}/g)].map((m) => m[1]!.trim());
}

test("stub-host sentinel (BH3): the prelude's only manifest-dependent injection is __hbcHost", () => {
  const allowed = new Set([
    "JSON.stringify(run)", "JSON.stringify(seed)", "JSON.stringify(firstNative)", "JSON.stringify(wrapFactories)", "JSON.stringify(webpack)", "JSON.stringify(throwStack)", "TRACE_PREFIX", "hostPrelude(plan)",
    // Deterministic prelude D2-D4: run settings (seed, virtual-clock epoch,
    // the engine's job-queue mode) and numeric stream / creep constants ...
    "det.seed", "JSON.stringify(det.epochMs)", 'JSON.stringify(clock.microtasks ?? "engine")', "STREAM_NATIVE_RANDOM", "STREAM_CRYPTO", "CREEP_AFTER",
    // ... and fixed code blocks from boot-host/clock.ts. None takes a plan or
    // manifest argument: clockPreludeJs reads only the run settings \`det\`.
    "PRNG_JS", "clockPreludeJs(det)", "runLoopJs()",
  ]);
  // The allow-list itself stays plan-free: only hostPrelude(plan) may name
  // the plan, the host or the natives.
  assert.deepEqual([...allowed].filter((h) => h !== "hostPrelude(plan)" && /\b(plan|host|natives|manifest)\b/i.test(h)), [], "an allowed hole other than hostPrelude(plan) reads the plan / host / natives");
  const holes = templateHoles("boot-equiv.ts", "export function buildPrelude(");
  assert.deepEqual(holes.filter((h) => !allowed.has(h)), [], "buildPrelude interpolates something other than run settings / TRACE_PREFIX / hostPrelude(plan)");
  assert.deepEqual(holes.filter((h) => h === "hostPrelude(plan)"), ["hostPrelude(plan)"], "exactly one host section");
  assert.deepEqual(templateHoles("boot-host/index.ts", "export function hostPrelude("), ["JSON.stringify(plan)"]);
  // clock.ts (PRNG_JS, clockPreludeJs, runLoopJs) cannot reach the plan: it
  // imports only the sandbox PRNG.
  const clockSrc = readFileSync(new URL("../../../src/harness/boot-host/clock.ts", import.meta.url), "utf8");
  assert.deepEqual([...clockSrc.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]), ["../sandbox.ts"]);
  // Crawler T17 / AT-27: the crawl fragments are fixed text (the plan reaches them only via __hbcHost).
  assert.deepEqual(templateHoles("boot-host/prelude/ui-tree.ts", "const FRAGMENT = `"), []);
  // Crawler T18: the events fragment too; the episode (__hbcCrawl) arrives inside the __hbcHost JSON.
  assert.deepEqual(templateHoles("boot-host/prelude/events.ts", "const FRAGMENT = `"), []);
  // Crawler T20: the coverage fragment too; its bitmap size arrives as __hbcHost.crawl.coverage.
  assert.deepEqual(templateHoles("boot-host/prelude/coverage.ts", "const FRAGMENT = `"), []);
  const p = buildPrelude(0, 3, true, null, deriveNativeManifest(inputs.find((i) => i.id === "native-manifest#all")!.source), false, false);
  assert.equal(p.split("var __hbcHost = ").length, 2);
  for (const gone of ["__hbcNatives = {", "__hbcSync = {", "__hbcPromises = {", "__hbcInstallGlobals = [", "__hbcJsiGlobals = [", "__hbcJsiValues = {", "NitroModules$/", "ExpoModulesCore$/"]) assert.ok(!p.includes(gone), `prelude still carries ${gone}`);
});
