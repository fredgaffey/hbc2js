// tests/gate/native/dex-wire.test.ts
// spec 27 §L10 wiring: the standalone DEX method-body reader feeds ingestion.
// (1) §L2: a module whose `getName()` is a constant return the fixed 6-byte
// pattern does not match (const-string/jumbo, a move-object) still gets its
// JS name, via `evalConstStringReturn`. (2) §L6: a BuildConfig String field
// assigned only in `<clinit>` gets its value via `evalClinitStatics`, tagged
// `resolvedBy:"dex-clinit"`; a `static_values` literal always wins over it.
// Pure and in-memory: synthetic DEX from tests/support/dex-builder.ts inside
// a fake container — no APK, no hermesc.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEnvRows } from "../../../src/native/env.ts";
import { buildNativeTables, type NativeContainer } from "../../../src/native/ingest.ts";
import { DexBuilder } from "../../support/dex-builder.ts";

const lo = (v: number): number => v & 0xffff;
const hi = (v: number): number => (v >>> 16) & 0xffff;
const CONST4 = 0x12, CONST_STRING = 0x1a, CONST_STRING_JUMBO = 0x1b, MOVE_OBJECT = 0x07;
const RETURN_VOID = 0x0e, RETURN_OBJECT = 0x11, SPUT_OBJECT = 0x69, SPUT_BOOLEAN = 0x6a, INVOKE_STATIC = 0x71;
const BRIDGE = "Lcom/facebook/react/bridge/ReactContextBaseJavaModule;";
const STR = "Ljava/lang/String;";

function container(dex: Uint8Array): NativeContainer {
  return { label: "mem", sha256: "0".repeat(64), list: () => ["classes.dex"], read: (n) => (n === "classes.dex" ? dex : null) };
}

function moduleDex(getNameBody: (s: (x: string) => number) => number[]): Uint8Array {
  const b = new DexBuilder();
  const cls = "Lcom/example/FooModule;";
  const m = b.method(cls, "getName", STR);
  const insns = getNameBody((x) => b.string(x));
  b.cls(cls, { superName: BRIDGE, virtual: [{ method: m, code: { insns, registers: 2, ins: 1 } }] });
  return b.build();
}

test("dex-wire §L2: getName() via const-string/jumbo + move-object resolves through the L10 fallback", () => {
  const dex = moduleDex((s) => [CONST_STRING_JUMBO | (0 << 8), lo(s("FooNative")), hi(s("FooNative")), MOVE_OBJECT | (1 << 8) | (0 << 12), RETURN_OBJECT | (1 << 8)]);
  const t = buildNativeTables(container(dex));
  const getName = t.methods.find((m) => m.name === "getName")!;
  assert.equal(getName.constStringReturn, "FooNative");
  assert.equal(t.reactModules.length, 1);
  assert.equal(t.reactModules[0]!.jsName, "FooNative");
  assert.equal(t.reactModules[0]!.nameEvidence, "getName-const");
});

test("dex-wire §L2: the trivial 6-byte shape still resolves; a non-constant getName() stays unresolved", () => {
  const trivial = buildNativeTables(container(moduleDex((s) => [CONST_STRING, s("Plain"), RETURN_OBJECT])));
  assert.equal(trivial.reactModules[0]!.jsName, "Plain");
  const viaCall = buildNativeTables(container(moduleDex(() => [INVOKE_STATIC | (0 << 12), 0, 0, RETURN_OBJECT])));
  assert.equal(viaCall.methods.find((m) => m.name === "getName")!.constStringReturn, null);
  assert.equal(viaCall.reactModules[0]?.nameEvidence ?? "unresolved", "unresolved");
});

const BC = "Lcom/example/app/BuildConfig;";

function buildConfigDex(clinit: (f: Record<string, number>, s: (x: string) => number) => number[], staticValues?: (string | null)[]): Uint8Array {
  const b = new DexBuilder();
  // Field order = static_values order: LITERAL first, so a one-entry array covers only it.
  const f: Record<string, number> = {
    LITERAL: b.field(BC, STR, "LITERAL"),
    API_URL: b.field(BC, STR, "API_URL"),
    DEBUG: b.field(BC, "Z", "DEBUG"),
  };
  const m = b.method(BC, "<clinit>", "V");
  const insns = clinit(f, (x) => b.string(x));
  b.cls(BC, { staticFields: Object.values(f), ...(staticValues === undefined ? {} : { staticValues }), direct: [{ method: m, code: { insns, registers: 2 } }] });
  return b.build();
}

test("dex-wire §L6: a BuildConfig String assigned only in <clinit> is recovered with resolvedBy dex-clinit", () => {
  const dex = buildConfigDex((f, s) => [
    CONST_STRING | (0 << 8), s("https://api.example.test"), SPUT_OBJECT | (0 << 8), f["API_URL"]!,
    CONST4 | (1 << 8) | (1 << 12), SPUT_BOOLEAN | (1 << 8), f["DEBUG"]!,
    RETURN_VOID,
  ]);
  const env = buildNativeTables(container(dex)).env;
  assert.deepEqual(env.find((r) => r.key === "API_URL"), { key: "API_URL", value: "https://api.example.test", source: "BuildConfig", resolvedBy: "dex-clinit" });
  // LITERAL: no static_values, no sput -> key-only, never guessed.
  assert.deepEqual(env.find((r) => r.key === "LITERAL"), { key: "LITERAL", value: "unresolved", source: "BuildConfig", resolvedBy: "none" });
  assert.equal(env.find((r) => r.key === "DEBUG"), undefined, "non-String BuildConfig fields are not env rows");
});

test("dex-wire §L6 precedence: static_values is kept when <clinit> does not write the field or is refused; a null literal yields to <clinit>", () => {
  const dex = buildConfigDex(
    (f, s) => [
      CONST_STRING | (0 << 8), s("api-from-clinit"), SPUT_OBJECT | (0 << 8), f["API_URL"]!,
      RETURN_VOID,
    ],
    ["from-static-values", null],
  );
  const env = buildNativeTables(container(dex)).env;
  assert.deepEqual(env.find((r) => r.key === "LITERAL"), { key: "LITERAL", value: "from-static-values", source: "BuildConfig", resolvedBy: "own-parser" });
  assert.deepEqual(env.find((r) => r.key === "API_URL"), { key: "API_URL", value: "api-from-clinit", source: "BuildConfig", resolvedBy: "dex-clinit" });

  const refused = buildNativeTables(container(buildConfigDex(
    (f, s) => [
      CONST_STRING | (0 << 8), s("x"), SPUT_OBJECT | (0 << 8), f["LITERAL"]!,
      CONST_STRING | (0 << 8), s("y"), SPUT_OBJECT | (0 << 8), f["API_URL"]!,
      INVOKE_STATIC | (0 << 12), 0, 0,
      RETURN_VOID,
    ],
    ["from-static-values"],
  ))).env;
  assert.deepEqual(refused.find((r) => r.key === "LITERAL"), { key: "LITERAL", value: "from-static-values", source: "BuildConfig", resolvedBy: "own-parser" });
  assert.deepEqual(refused.find((r) => r.key === "API_URL"), { key: "API_URL", value: "unresolved", source: "BuildConfig", resolvedBy: "none" });
});

test("dex-wire §L6 precedence: when static_values and <clinit> disagree, the <clinit> value (what the app sees at runtime) wins", () => {
  const dex = buildConfigDex(
    (f, s) => [
      CONST_STRING | (0 << 8), s("from-clinit"), SPUT_OBJECT | (0 << 8), f["LITERAL"]!,
      RETURN_VOID,
    ],
    ["from-static-values"],
  );
  const env = buildNativeTables(container(dex)).env;
  assert.deepEqual(env.find((r) => r.key === "LITERAL"), { key: "LITERAL", value: "from-clinit", source: "BuildConfig", resolvedBy: "dex-clinit" });
});

test("dex-wire §L6 precedence across channels: strings.xml and BuildConfig rows for one key are both kept, neither overwrites", () => {
  const rows = buildEnvRows(
    [{ key: "native:res:com.example.app/string/API_URL", type: "string", config: "default", value: "from-strings" } as never],
    [{ className: BC, name: "API_URL", type: STR, clinitValue: "from-clinit" }],
  );
  assert.deepEqual(rows, [
    { key: "API_URL", value: "from-clinit", source: "BuildConfig", resolvedBy: "dex-clinit" },
    { key: "API_URL", value: "from-strings", source: "strings.xml", resolvedBy: "own-parser" },
  ]);
});
