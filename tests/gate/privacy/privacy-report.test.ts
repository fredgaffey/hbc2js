// privacy-report (docs/specs/37-privacy-report.md): the signature table, the
// pure report builder, and the CLI on a synthetic fixture
// (tests/fixtures/privacy/app.js, compiled with tools/hermesc/v96).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { hostMatches, identifierSignature, sdkForHost, sdkForNativeModuleString, sdkForPackage, sdkForSoLib, SDK_SIGNATURES, ID_QUERY_PARAM, IDENTIFIER_SIGNATURES } from "../../../src/privacy/signatures.ts";
import { buildPrivacyReport, classifyUrl, hostOf, permissionSensitivity, urlsIn } from "../../../src/privacy/report.ts";
import type { BuildInput, StringHit } from "../../../src/privacy/report.ts";
import { formatPrivacyReport } from "../../../src/privacy/format.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const FIX = join(repoRoot(), "tests", "fixtures", "privacy", "v96.hbc");
const run = (args: readonly string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("signature table: ids unique, every SDK identifiable by a package or host, host match is by label suffix", () => {
  assert.equal(new Set(SDK_SIGNATURES.map((s) => s.id)).size, SDK_SIGNATURES.length);
  for (const s of SDK_SIGNATURES) assert.ok(s.packages.length + s.hosts.length > 0, s.id);
  assert.ok(hostMatches("o1.ingest.sentry.io", "sentry.io"));
  assert.ok(hostMatches("SENTRY.IO", "sentry.io"));
  assert.ok(!hostMatches("notsentry.io", "sentry.io"), "suffix must be on a label boundary");
  assert.deepEqual(sdkForHost("api2.amplitude.com").map((s) => s.id), ["amplitude"]);
  assert.deepEqual(sdkForHost("api.example.com"), []);
  assert.deepEqual(sdkForPackage("@sentry/react-native").map((s) => s.id), ["sentry"]);
  assert.deepEqual(sdkForPackage("@react-native-firebase/crashlytics").map((s) => s.id), ["crashlytics"]);
  assert.deepEqual(sdkForPackage("@react-native-firebase/app"), [], "the firebase core package is not itself a tracker");
  assert.deepEqual(sdkForSoLib("libbugsnag-ndk.so").map((s) => s.id), ["bugsnag"]);
  assert.deepEqual(sdkForNativeModuleString("RNSentry").map((m) => [m.sdk.id, m.strong]), [["sentry", true]]);
  assert.deepEqual(sdkForNativeModuleString("Adjust").map((m) => [m.sdk.id, m.strong]), [["adjust", false]], "generic names are weak evidence");
  assert.equal(new Set(IDENTIFIER_SIGNATURES.map((s) => s.name)).size, IDENTIFIER_SIGNATURES.length);
  assert.equal(identifierSignature("getUniqueId")?.kind, "device-id");
  assert.equal(identifierSignature("getUniqueId")?.shape, "api");
  assert.equal(identifierSignature("deviceId")?.shape, "key");
  assert.equal(identifierSignature("getuniqueid"), undefined, "exact, case-sensitive");
  assert.ok(ID_QUERY_PARAM.test("https://x.test.com/check?uniqueId="));
  assert.ok(ID_QUERY_PARAM.test("https://x.test.com/a?x=1&device_id="));
  assert.ok(!ID_QUERY_PARAM.test("https://x.test.com/guid=1"));
});

test("URL extraction and classification: userinfo, bare hosts, docs, prose links, code/literal/string-only", () => {
  assert.equal(hostOf("https://key@o42.ingest.sentry.io/77"), "o42.ingest.sentry.io");
  assert.equal(hostOf("https://"), null);
  assert.deepEqual(urlsIn("see https://a.test.com/x, and wss://b.test.com/s."), ["https://a.test.com/x", "wss://b.test.com/s"]);
  assert.deepEqual(urlsIn("api.segment.io"), ["api.segment.io"]);
  assert.deepEqual(urlsIn("com.facebook.react"), [], "a Java package name is not a host");
  const code = { fns: [1], bufferFns: [] };
  assert.equal(classifyUrl("https://www.w3.org/2000/svg", "https://www.w3.org/2000/svg", code), "link-or-doc");
  const prose = "Something went wrong while rendering this component tree, please read https://errors.test.com/e/42 for the details and remedies.";
  assert.equal(classifyUrl("https://errors.test.com/e/42", prose, code), "link-or-doc");
  assert.equal(classifyUrl("https://a.test.com", "https://a.test.com", code), "code");
  assert.equal(classifyUrl("https://a.test.com", "https://a.test.com", { fns: [], bufferFns: [3] }), "literal");
  assert.equal(classifyUrl("https://a.test.com", "https://a.test.com", { fns: [], bufferFns: [] }), "string-only");
  assert.equal(permissionSensitivity("android.permission.ACCESS_FINE_LOCATION"), "precise location");
  assert.equal(permissionSensitivity("com.google.android.gms.permission.AD_ID"), "advertising ID");
  assert.equal(permissionSensitivity("android.permission.INTERNET"), null);
});

function input(hits: StringHit[], extra: Partial<BuildInput> = {}): BuildInput {
  return {
    input: "x.apk",
    bundlePath: "app/assets/index.android.bundle",
    facts: { hbcVersion: 96, functions: 100, strings: 50, modules: 10, undecodable: 0, reactNativeVersion: null, reactNativeVersionSource: null },
    hits,
    ownerOfModule: new Map([[5, "@sentry/react-native@5.0.0"]]),
    packages: [{ name: "@sentry/react-native", version: "5.0.0", how: "signature-match" }],
    apk: { packageName: "com.test.app", permissions: ["android.permission.CAMERA", "android.permission.INTERNET"], nativeLibs: ["libsentry.so", "libhermes.so"], manifestSource: "heuristic", bundleEntry: "assets/index.android.bundle", otherBundles: [] },
    notes: [],
    ...extra,
  };
}

test("report builder: SDK evidence and confidence, owners, identifier-to-endpoint flows, closer-look commands, honesty sections", () => {
  const hits: StringHit[] = [
    { sid: 1, string: "https://k@o1.ingest.sentry.io/2", fns: [], bufferFns: [40], modules: [5] },
    { sid: 2, string: "https://api.shop.test.com/v1/me", fns: [21, 22], bufferFns: [], modules: [3] },
    { sid: 3, string: "getUniqueId", fns: [22], bufferFns: [], modules: [3] },
    { sid: 4, string: "https://never.test.com/", fns: [], bufferFns: [], modules: [] },
    { sid: 5, string: "https://v.test.net/check?uniqueId=", fns: [30], bufferFns: [], modules: [4] },
    { sid: 6, string: "deviceId", fns: [], bufferFns: [], modules: [] },
  ];
  const r = buildPrivacyReport(input(hits));
  const sentry = r.sdks.find((s) => s.id === "sentry")!;
  assert.equal(sentry.confidence, "high");
  assert.deepEqual(new Set(sentry.evidence.map((e) => e.kind)), new Set(["package", "so-lib", "host"]));
  const shop = r.endpoints.find((h) => h.host === "api.shop.test.com")!;
  assert.equal(shop.counts.code, 1);
  assert.deepEqual(shop.urls[0]!.owners, ["unknown"], "F4: deps ran, no package owns the module");
  assert.match(formatPrivacyReport(r), /owner: unknown/);
  assert.doesNotMatch(formatPrivacyReport(r), /unidentified package/);
  assert.deepEqual(r.endpoints.find((h) => h.host === "o1.ingest.sentry.io")!.urls[0]!.owners, ["@sentry/react-native@5.0.0"]);
  assert.equal(r.endpoints.find((h) => h.host === "never.test.com")!.urls[0]!.use, "string-only");
  assert.deepEqual(r.flows.map((f) => [f.scope, f.identifier, f.host, f.where]), [
    ["url-query-param", "uniqueId", "v.test.net", 30],
    ["same-function", "getUniqueId", "api.shop.test.com", 22],
  ]);
  assert.ok(r.closerLook.some((c) => c.command === "hbc2js decompile app/assets/index.android.bundle --fn 22"));
  assert.ok(r.closerLook.some((c) => c.command.endsWith("--fn 30")));
  assert.deepEqual(r.permissions.rows.map((p) => p.sensitive), ["camera", null]);
  assert.ok(r.searched.length >= 4 && r.notSearched.length >= 2);
  const text = formatPrivacyReport(r);
  for (const h of ["## 1. App facts", "## 2. Network endpoints", "## 3. SDKs", "## 4. Device identifiers", "## 5. Permissions", "## 6. Needs a closer look", "## What was searched", "Not searched:"]) assert.ok(text.includes(h), h);
  assert.ok(!text.includes("never.test.com/"), "string-only URLs stay out of the default view");
  assert.ok(formatPrivacyReport(r, { all: true }).includes("never.test.com/"));
  assert.match(text, /data-only reference|literal in fn 40/);
  const none = formatPrivacyReport(buildPrivacyReport(input([], { packages: null, ownerOfModule: null, apk: null })));
  assert.match(none, /None of the SDKs in the signature table matched \(see 'What was searched'\)/);
  assert.match(none, /npm packages: not identified \(--no-deps\)/);
  assert.doesNotMatch(none, /no tracking/i);
});

test("privacy-report CLI on the synthetic fixture: literal-buffer DSN, SDKs, identifier flow, --json/--out, usage", () => {
  const t = run(["privacy-report", FIX, "--no-deps"]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /`https:\/\/abc123@o42\.ingest\.sentry\.io\/77` \[literal\] literal in fn \d+; module 1/);
  assert.match(t.stdout, /\*\*Sentry\*\* \[crash-reporting\], confidence high/);
  assert.match(t.stdout, /\*\*Amplitude\*\*/);
  assert.match(t.stdout, /uniqueId -> updates\.vendor-cdn\.test\.net .*url-query-param/);
  assert.match(t.stdout, /getUniqueId -> updates\.vendor-cdn\.test\.net .*same-function/);
  assert.match(t.stdout, /documentation-link host\(s\) omitted/);
  assert.match(t.stdout, /hbc2js decompile \S+v96\.hbc --fn \d+/);
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-privacy-"));
  try {
    const out = join(dir, "r.json");
    const j = run(["privacy-report", FIX, "--json", "--no-deps", "--out", out]);
    assert.equal(j.status, 0, j.stderr);
    const r = JSON.parse(readFileSync(out, "utf8")) as { schema: string; facts: { modules: number; functions: number }; endpoints: { host: string }[] };
    assert.equal(r.schema, "hbc2js.privacy-report/1");
    assert.equal(r.facts.modules, 4);
    assert.ok(r.endpoints.some((h) => h.host === "api.example-shop.test.com"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(run(["privacy-report"]).status, 2);
  const fs = run(["find-string", FIX, "sentry"]);
  assert.match(fs.stdout, /fns=\d+\tmodules=1\tuse=value\t/, "find-string resolves object-literal buffers (findstr-r3 format: the literal-building function, use=value)");
});

test("privacy-report on a synthetic APK: bundle extraction, .so SDK evidence, manifest permissions", (t) => {
  if (spawnSync("zip", ["-v"]).status !== 0 || spawnSync("unzip", ["-v"]).status !== 0) {
    t.skip("zip/unzip not on PATH");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-privacy-apk-"));
  try {
    mkdirSync(join(dir, "assets"));
    mkdirSync(join(dir, "lib", "arm64-v8a"), { recursive: true });
    writeFileSync(join(dir, "assets", "index.android.bundle"), readFileSync(FIX));
    writeFileSync(join(dir, "lib", "arm64-v8a", "libbugsnag-ndk.so"), "");
    const utf16 = (s: string) => Buffer.concat([Buffer.from(s, "utf16le"), Buffer.alloc(2)]);
    writeFileSync(join(dir, "AndroidManifest.xml"), Buffer.concat([Buffer.alloc(8), utf16("android.permission.ACCESS_FINE_LOCATION"), utf16("android.permission.INTERNET")]));
    const apk = join(dir, "t.apk");
    assert.equal(spawnSync("zip", ["-qr", apk, "assets", "lib", "AndroidManifest.xml"], { cwd: dir }).status, 0);
    const r = run(["privacy-report", apk, "--no-deps"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Bundle: assets\/index\.android\.bundle/);
    assert.match(r.stdout, /\*\*Bugsnag\*\*.*\n  - so-lib: lib\/\*\/libbugsnag-ndk\.so in the APK/);
    assert.match(r.stdout, /android\.permission\.ACCESS_FINE_LOCATION: precise location/);
    assert.match(r.stdout, /hbc2js decompile app\/assets\/index\.android\.bundle --fn \d+/);
    assert.ok(existsSync(apk));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report builder: a function naming many identifier APIs is an API table, not a read; same-module look picks a function in that module", () => {
  const names = ["getUniqueId", "getAndroidId", "getIpAddress", "getMacAddress", "getSerialNumber"];
  const hits: StringHit[] = names.map((n, i) => ({ sid: 10 + i, string: n, fns: n === "getUniqueId" ? [7, 50] : [7], bufferFns: [], modules: n === "getUniqueId" ? [1, 9] : [1] }));
  hits.push({ sid: 20, string: "https://r.test.com/v?x=1", fns: [51], bufferFns: [], modules: [9] });
  const r = buildPrivacyReport(input(hits, { moduleOfFn: new Map([[7, 1], [50, 9], [51, 9]]) }));
  assert.deepEqual(r.apiTables, [{ fn: 7, module: 1, names: [...names].sort() }]);
  assert.deepEqual(r.identifiers.find((i) => i.name === "getUniqueId")!.fns, [50]);
  assert.deepEqual(r.identifiers.find((i) => i.name === "getAndroidId")!.fns, []);
  assert.deepEqual(r.flows.map((f) => [f.scope, f.identifier, f.where]), [["same-module", "getUniqueId", 9]]);
  assert.ok(r.closerLook.some((c) => c.command.endsWith("--fn 50") && c.why.includes("module 9")));
  assert.match(formatPrivacyReport(r), /fn 7 \(module 1\) names 5 identifier APIs at once/);
});

test("F10: template fragments are not endpoints; documentation links are counted, not listed by host", () => {
  assert.equal(hostOf("https://{region}.api.test.com/v1"), null);
  assert.equal(hostOf("https://${host}/x"), null);
  assert.equal(hostOf("https://api.{region}.test.com"), null);
  assert.equal(hostOf("https://api.test.com/{id}/x"), "api.test.com", "a path template does not hide the host");
  const hits: StringHit[] = [
    { sid: 1, string: "https://{region}.api.test.com/v1", fns: [3], bufferFns: [], modules: [1] },
    { sid: 2, string: "https://docs.reactjs.org/x", fns: [3], bufferFns: [], modules: [1] },
    { sid: 3, string: "https://seen.test.com/", fns: [], bufferFns: [], modules: [] },
    { sid: 4, string: "https://live.test.com/", fns: [4], bufferFns: [], modules: [1] },
  ];
  const r = buildPrivacyReport(input(hits));
  assert.ok(!r.endpoints.some((h) => h.host.includes("{")));
  const text = formatPrivacyReport(r);
  assert.doesNotMatch(text, /\{region\}/);
  assert.doesNotMatch(text, /reactjs\.org/, "doc hosts are not named in the default view");
  assert.match(text, /1 documentation-link host\(s\) omitted/);
  assert.match(text, /Not shown: 1 host\(s\).*seen\.test\.com/);
  assert.match(formatPrivacyReport(r, { all: true }), /reactjs\.org/);
});

test("F13: the native/dex gap is a top-level caveat before section 1, not only a footer", () => {
  const r = buildPrivacyReport(input([]));
  assert.ok(r.caveats.some((c) => /dex/.test(c) && /\.so/.test(c)));
  assert.ok(!r.notSearched.some((c) => /dex/.test(c)), "not repeated in the footer");
  const text = formatPrivacyReport(r);
  const at = text.indexOf("dex");
  assert.ok(at > 0 && at < text.indexOf("## 1. App facts"), "caveat precedes the first section");
  assert.match(text, /\*\*Caveat:\*\* .*JavaScript bundle only/);
});

test("F11: each identifier hit carries confidence and owner; the SDK signatures tested are listed even at zero matches", () => {
  const hits: StringHit[] = [
    { sid: 1, string: "https://api.shop.test.com/v1/me", fns: [21], bufferFns: [], modules: [3] },
    { sid: 2, string: "getUniqueId", fns: [21], bufferFns: [], modules: [3] },
    { sid: 3, string: "getAndroidId", fns: [60], bufferFns: [], modules: [5] },
    { sid: 4, string: "getMacAddress", fns: [70], bufferFns: [], modules: [8] },
    { sid: 5, string: "deviceId", fns: [71], bufferFns: [], modules: [8] },
  ];
  const r = buildPrivacyReport(input(hits));
  const conf = (n: string) => r.identifiers.find((i) => i.name === n)!.confidence;
  assert.equal(conf("getUniqueId"), "high", "API name loaded in the function that builds an endpoint URL");
  assert.equal(conf("getAndroidId"), "low", "inside an identified library package");
  assert.equal(conf("getMacAddress"), "medium", "API name in unattributed code, no endpoint nearby");
  assert.equal(conf("deviceId"), "low", "a field name is weaker");
  const text = formatPrivacyReport(r);
  assert.match(text, /- getUniqueId \[.*\]: .*owner: unknown; confidence high/);
  assert.match(text, /- getAndroidId \[.*\]: .*owner: @sentry\/react-native@5\.0\.0; confidence low/);
  assert.equal(r.sdksTested.length, SDK_SIGNATURES.length);
  assert.deepEqual(r.sdksTested.filter((s) => s.matched).map((s) => s.id), ["sentry"]);
  assert.match(text, /Tested, no evidence found \(\d+ of \d+ signatures\): .*Bugsnag/);
  const none = formatPrivacyReport(buildPrivacyReport(input([], { packages: null, ownerOfModule: null, apk: null })));
  assert.match(none, new RegExp(`Tested, no evidence found \\(${SDK_SIGNATURES.length} of ${SDK_SIGNATURES.length} signatures\\)`));
});

test("F5: identifiers rank by confidence; library method tables (3+ API names) collapse and their module is not sent to a closer look", () => {
  const hits: StringHit[] = [
    // module 7: a device-info style method table (fn 71 names 3 APIs) plus a read elsewhere in the module (fn 72)
    { sid: 1, string: "getUniqueId", fns: [71, 72], bufferFns: [], modules: [7] },
    { sid: 2, string: "getAndroidId", fns: [71], bufferFns: [], modules: [7] },
    { sid: 3, string: "getMacAddress", fns: [71], bufferFns: [], modules: [7] },
    // module 8: a lone read in unattributed code (fn 80)
    { sid: 4, string: "getSerialNumber", fns: [80], bufferFns: [], modules: [8] },
    // module 9: a read next to the endpoint URL, same function (fn 90)
    { sid: 5, string: "getIpAddress", fns: [90], bufferFns: [], modules: [9] },
    { sid: 6, string: "https://api.shop.test.com/v1/me", fns: [90], bufferFns: [], modules: [9] },
  ];
  const r = buildPrivacyReport(input(hits, { moduleOfFn: new Map([[71, 7], [72, 7], [80, 8], [90, 9]]) }));
  assert.deepEqual(r.apiTables, [{ fn: 71, module: 7, names: ["getAndroidId", "getMacAddress", "getUniqueId"] }]);
  const names = r.identifiers.map((i) => i.name);
  assert.equal(names[0], "getIpAddress", "same-function with an endpoint ranks first");
  assert.ok(names.indexOf("getSerialNumber") < names.indexOf("getAndroidId"), "a real read outranks a name only in a table");
  const cmds = r.closerLook.map((c) => c.command.replace(/.* /, ""));
  assert.equal(cmds[0], "90");
  assert.ok(cmds.includes("80"));
  assert.ok(!cmds.includes("72") && !cmds.includes("71"), "the table's module is collapsed out of the closer look");
  assert.match(formatPrivacyReport(r), /fn 71 \(module 7\) names 3 identifier APIs at once/);
});

test("F8: SDK pointers go to the init call site (first caller, climbing out of the SDK's own module), not the native binding", () => {
  const hits: StringHit[] = [{ sid: 1, string: "RNSentry", fns: [40], bufferFns: [], modules: [5] }];
  const callers = new Map<number, { fn: number; kind: string }>([[40, { fn: 41, kind: "call" }], [41, { fn: 90, kind: "call" }]]);
  const asked: number[] = [];
  const r = buildPrivacyReport(input(hits, { moduleOfFn: new Map([[40, 5], [41, 5], [90, 2]]), initSiteOf: (fn) => (asked.push(fn), callers.get(fn)) }));
  const sentry = r.closerLook.find((c) => c.why.startsWith("Sentry"))!;
  assert.ok(sentry.command.endsWith("--fn 90"), sentry.command);
  assert.match(sentry.why, /init call site: first caller of fn 40 outside module 5/);
  assert.deepEqual(asked, [40, 41], "stops climbing once the caller leaves the SDK's module");
  // no caller known: falls back to the binding function
  const r2 = buildPrivacyReport(input(hits, { initSiteOf: () => undefined }));
  assert.ok(r2.closerLook.find((c) => c.why.startsWith("Sentry"))!.command.endsWith("--fn 40"));
});

test("F8: on the synthetic fixture the Sentry pointer is a caller, resolved from the bytecode", () => {
  const j = run(["privacy-report", FIX, "--json", "--no-deps"]);
  const rep = JSON.parse(j.stdout) as { closerLook: { why: string; command: string }[] };
  const s = rep.closerLook.find((c) => c.why.startsWith("Sentry"))!;
  assert.match(s.why, /init call site|binding function/);
});

test("F9: --progress prints per-stage lines including the deps stages; the deps result is cached per bundle hash", () => {
  const cache = mkdtempSync(join(tmpdir(), "hbc2js-privacy-cache-"));
  const env = { ...process.env, HBC2JS_CACHE_DIR: cache };
  const go = (extra: readonly string[]) => spawnSync(process.execPath, [CLI, "privacy-report", FIX, "--json", ...extra], { encoding: "utf8", env });
  try {
    const first = go(["--progress"]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /privacy-report: decoding the bytecode/);
    assert.match(first.stderr, /privacy-report: matching \d+ modules against \d+ signature file/, "deps stage lines reach stderr");
    assert.match(first.stderr, /privacy-report: building the report/);
    const files = readdirSync(join(cache, "privacy-deps"));
    assert.equal(files.length, 1);
    const second = go(["--progress"]);
    assert.match(second.stderr, /deps result cached/);
    assert.doesNotMatch(second.stderr, /matching \d+ modules/);
    assert.equal(second.stdout, first.stdout, "cached run gives the identical report");
    const fresh = go(["--progress", "--fresh-deps"]);
    assert.match(fresh.stderr, /matching \d+ modules/);
    assert.equal(fresh.stdout, first.stdout);
    assert.equal(go([]).stderr, "", "silent without --progress when stderr is not a TTY");
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test("mutation-driven: table threshold boundary, ranking tie-breaks, confidence rules, init-site hop cap", () => {
  // two API names in one function is NOT a table
  const two: StringHit[] = [
    { sid: 1, string: "getUniqueId", fns: [7], bufferFns: [], modules: [1] },
    { sid: 2, string: "getAndroidId", fns: [7], bufferFns: [], modules: [1] },
  ];
  assert.deepEqual(buildPrivacyReport(input(two)).apiTables, []);
  // equal confidence and fn count: API names rank before field names
  const mix: StringHit[] = [
    { sid: 1, string: "deviceId", fns: [8], bufferFns: [], modules: [2] },
    { sid: 2, string: "getMacAddress", fns: [9], bufferFns: [], modules: [3] },
  ];
  const mixR = buildPrivacyReport(input(mix, { ownerOfModule: new Map() }));
  assert.equal(mixR.identifiers.find((i) => i.name === "deviceId")!.confidence, "low", "a field name loaded by a function is still low");
  assert.equal(mixR.identifiers.find((i) => i.name === "getMacAddress")!.confidence, "medium");
  const lowA: StringHit[] = [
    { sid: 1, string: "deviceId", fns: [8], bufferFns: [], modules: [2] },
    { sid: 2, string: "getSerialNumber", fns: [], bufferFns: [], modules: [3] },
  ];
  assert.deepEqual(buildPrivacyReport(input(lowA, { ownerOfModule: new Map() })).identifiers.map((i) => i.name), ["getSerialNumber", "deviceId"], "equal confidence (low): API name before field name");
  assert.equal(buildPrivacyReport(input(lowA, { ownerOfModule: new Map() })).identifiers[0]!.confidence, "low", "an API name no function loads is low");
  // mixed owners (a package and unattributed code) are not 'inside a library'
  const mixedOwners: StringHit[] = [{ sid: 1, string: "getUniqueId", fns: [8, 9], bufferFns: [], modules: [5, 6] }];
  assert.equal(buildPrivacyReport(input(mixedOwners)).identifiers[0]!.confidence, "medium");
  // a field name in the function that builds an endpoint URL is medium (the flow's own confidence), not high
  const field: StringHit[] = [
    { sid: 1, string: "deviceId", fns: [8], bufferFns: [], modules: [2] },
    { sid: 2, string: "https://api.shop.test.com/v1/me", fns: [8], bufferFns: [], modules: [2] },
  ];
  const fr = buildPrivacyReport(input(field));
  assert.equal(fr.identifiers.find((i) => i.name === "deviceId")!.confidence, "medium");
  // init-site climbing is capped at 3 hops
  const chain = new Map<number, { fn: number; kind: string }>([[40, { fn: 41, kind: "call" }], [41, { fn: 42, kind: "call" }], [42, { fn: 43, kind: "call" }], [43, { fn: 44, kind: "call" }], [44, { fn: 45, kind: "call" }]]);
  const sdkHit: StringHit[] = [{ sid: 1, string: "RNSentry", fns: [40], bufferFns: [], modules: [5] }];
  const cr = buildPrivacyReport(input(sdkHit, { moduleOfFn: new Map([[40, 5], [41, 5], [42, 5], [43, 5], [44, 5], [45, 5]]), initSiteOf: (fn) => chain.get(fn) }));
  assert.ok(cr.closerLook.find((c) => c.why.startsWith("Sentry"))!.command.endsWith("--fn 43"));
});
