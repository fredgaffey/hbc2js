// tests/gate/native/host-members.test.ts
// docs/specs/27-native-side.md L3 "receiver tracking" (held-out sweep,
// 2026-11-30): on 9 real APKs the NativeModules channel reported 101-733
// `js-only` "modules" per app, because ANY property read (`Error`,
// `Function`, a method name) in a function that mentions NativeModules was a
// candidate. `index/host-members.jsonl` records only the members read off a
// value PROVEN to be the NativeModules host (or a TurboModuleRegistry
// `.get`/`.getEnforcing("X")` literal); when present, the join emits `js-only`
// only for those, while linking still accepts an exact-name co-occurrence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { splitProject } from "../../../src/split/index.ts";
import { writeArtifact } from "../../../src/artifact/write.ts";
import { buildHostMemberRows, type HostFact } from "../../../src/artifact/host-members.ts";
import { buildSeams, readJsSeamTables, type SeamJsTables } from "../../../src/native/seams.ts";
import type { NativeModuleRow } from "../../../src/native/schema.ts";
import type { FunctionRow, HostMemberRow, StringUseRole, StringUseRow } from "../../../src/artifact/schema.ts";

const STR = ["NativeModules", "Error", "Function", "Foo", "Crypto", "generateKey", "get", "getEnforcing", "Late", "cacheKey"];
const sid = (s: string): number => STR.indexOf(s);
const fnRow = (fn: number): FunctionRow => ({ fn, name: null, params: 0, module: null, parent: null, kind: "normal", offset: 0, size: 0, rendersJsx: false });
const uses = (fn: number, rows: readonly [StringUseRole, string][]): StringUseRow[] => rows.map(([role, s], n) => ({ sid: sid(s), fn, role, n }));
const mod = (name: string, methods: readonly string[]): NativeModuleRow => ({
  key: `native:module:${name}`,
  jsName: name,
  kind: "bridge",
  implClass: `native:type:Lcom/example/${name}Module;`,
  methods: methods.map((m) => ({ jsName: m, nativeMethod: `native:method:Lcom/example/${name}Module;->${m}()V` })),
  nameEvidence: "annotation",
  firstParty: null,
});

function tables(hostMembers: readonly HostMemberRow[] | undefined): SeamJsTables {
  return {
    strings: new Map(STR.map((s, i) => [i, s])),
    // fn 1: `_rn.NativeModules.Foo.x(); new Error(); Function(...)`; fn 2:
    // a captured `NativeModules` local whose receiver the walk cannot see.
    stringUses: [...uses(1, [["property-get", "NativeModules"], ["property-get", "Foo"], ["property-get", "Error"], ["property-get", "Function"]]), ...uses(2, [["property-get", "NativeModules"], ["property-get", "Crypto"], ["property-get", "generateKey"]])],
    globals: [],
    functions: [fnRow(1), fnRow(2)],
    ...(hostMembers !== undefined ? { hostMembers } : {}),
  };
}

test("with host-members present, a plain property read co-occurring with NativeModules is never a js-only module", () => {
  const rows = buildSeams(tables([{ fn: 1, host: "NativeModules", sid: sid("Foo"), n: 1 }]), [mod("Crypto", ["generateKey"])]);
  const jsOnly = rows.filter((r) => r.status === "js-only").map((r) => r.jsName);
  assert.deepEqual(jsOnly, ["Foo"]);
  assert.equal(rows.find((r) => r.jsName === "Foo")!.jsEvidence!.resolved, "points-to");
  // Exact-name co-occurrence still LINKS (receiver unseen through a capture).
  const crypto = rows.find((r) => r.key === "seam:Crypto.generateKey");
  assert.ok(crypto !== undefined && crypto.status === "linked", JSON.stringify(rows));
  assert.equal(crypto.jsEvidence!.resolved, "string-only");
});

test("without host-members (older artifact) the join keeps the loose co-occurrence rule", () => {
  const jsOnly = buildSeams(tables(undefined), [mod("Crypto", ["generateKey"])]).filter((r) => r.status === "js-only").map((r) => r.jsName);
  assert.deepEqual(jsOnly.sort(), ["Error", "Foo", "Function"]);
});

test("a TurboModuleRegistry host-member row links X even with no getEnforcing in the same function", () => {
  const rows = buildSeams(tables([{ fn: 3, host: "TurboModuleRegistry", sid: sid("Late"), n: 1 }]), [mod("Late", [])]);
  const late = rows.find((r) => r.jsName === "Late")!;
  assert.equal(late.status, "linked");
  assert.equal(late.channel, "TurboModuleRegistry");
  assert.equal(late.jsEvidence!.resolved, "points-to");
});

test("buildHostMemberRows: .get(\"X\") is a seam only on a module whose .getEnforcing is read somewhere", () => {
  const facts: HostFact[] = [
    { kind: "host-read", fn: 1, host: "NativeModules", sid: sid("Foo") },
    { kind: "host-read", fn: 1, host: "NativeModules", sid: sid("Foo") },
    { kind: "module-read", fn: 5, module: 7, member: "getEnforcing" },
    { kind: "module-call", fn: 6, module: 7, member: "get", argSid: sid("Late") },
    // module 9 never has .getEnforcing read: its `.get("cacheKey")` is a Map.
    { kind: "module-call", fn: 6, module: 9, member: "get", argSid: sid("cacheKey") },
    { kind: "host-call", fn: 8, host: "TurboModuleRegistry", member: "get", argSid: sid("Crypto") },
  ];
  assert.deepEqual(buildHostMemberRows(facts), [
    { fn: 1, host: "NativeModules", sid: sid("Foo"), n: 2 },
    { fn: 6, host: "TurboModuleRegistry", sid: sid("Late"), n: 1 },
    { fn: 8, host: "TurboModuleRegistry", sid: sid("Crypto"), n: 1 },
  ]);
});

test("fixture 66: host-members.jsonl names Crypto/Missing off NativeModules and X off TurboModuleRegistry, never a method name", () => {
  const hbc = join(repoRoot(), "tests", "fixtures", "constructs", "66-native-module-seams", "v96.hbc");
  assert.ok(existsSync(hbc));
  const bytes = readFileSync(hbc);
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-host-members-"));
  try {
    writeArtifact({ bytes, splitResult: splitProject(bytes, {}), outDir: dir, passes: {}, strictEnv: false, form: "flat" });
    const js = readJsSeamTables(dir)!;
    assert.ok(js.hostMembers !== undefined, "index/host-members.jsonl must be written and read back");
    const named = (host: string): string[] => [...new Set(js.hostMembers!.filter((r) => r.host === host).map((r) => js.strings.get(r.sid)!))].sort();
    assert.deepEqual(named("NativeModules"), ["Crypto", "Missing"]);
    assert.deepEqual(named("TurboModuleRegistry"), ["X"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
