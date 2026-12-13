// tests/gate/native/dex-code.test.ts
// spec 27 §L10 — the standalone DEX method-body reader: full-width Dalvik
// instruction decoding (every format, payload pseudo-instructions skipped by
// their declared size) and the two-use-case constant-flow evaluator
// (`getName()` const-string return; `<clinit>` sput constants), refusing
// everything else. All bytes are synthetic, assembled by
// tests/support/dex-builder.ts — no APKs, no real-world bytes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeInsns, evalClinitStatics, evalConstStringReturn, readCodeItem } from "../../../src/native/dex-code.ts";
import { parseDex } from "../../../src/native/dex.ts";
import { DexBuilder, type BuiltCode } from "../../support/dex-builder.ts";

// --- tiny assembler (code units per the Dalvik instruction-formats doc) ---
const lo = (v: number): number => v & 0xffff;
const hi = (v: number): number => (v >>> 16) & 0xffff;
const i10x = (op: number): number[] => [op];
const i11x = (op: number, a: number): number[] => [op | (a << 8)];
const i11n = (op: number, a: number, lit: number): number[] => [op | (a << 8) | ((lit & 0xf) << 12)];
const i12x = (op: number, a: number, b: number): number[] => [op | (a << 8) | (b << 12)];
const i21 = (op: number, a: number, bbbb: number): number[] => [op | (a << 8), lo(bbbb)];
const i31 = (op: number, a: number, v: number): number[] => [op | (a << 8), lo(v), hi(v)];
const CONST4 = 0x12, CONST16 = 0x13, CONST = 0x14, CONST_HIGH16 = 0x15;
const CONST_WIDE16 = 0x16, CONST_WIDE = 0x18, CONST_WIDE_HIGH16 = 0x19;
const CONST_STRING = 0x1a, CONST_STRING_JUMBO = 0x1b, MOVE_OBJECT = 0x07;
const RETURN_VOID = 0x0e, RETURN_OBJECT = 0x11, GOTO = 0x28;
const SPUT = 0x67, SPUT_WIDE = 0x68, SPUT_OBJECT = 0x69, SPUT_BOOLEAN = 0x6a, SPUT_CHAR = 0x6c, SPUT_SHORT = 0x6d;
const INVOKE_STATIC = 0x71, MOVE_RESULT = 0x0a;

function codeOf(insns: number[]): Uint8Array {
  // A bare code_item (registers=16, no tries) for the decoder-only tests.
  const out: number[] = [16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const n = insns.length;
  out.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24);
  for (const cu of insns) out.push(cu & 0xff, cu >> 8);
  return Uint8Array.from(out);
}

function decode(insns: number[]) {
  const item = readCodeItem(codeOf(insns), 0);
  assert.ok(item.ok, item.ok ? "" : item.reason);
  return decodeInsns(item.value.insns);
}

test("dex-code: decodes one instruction of every format at its documented width", () => {
  const stream = [
    ...i10x(0x00), // nop 10x
    ...i12x(0x01, 1, 2), // move 12x
    ...i11n(CONST4, 3, -2), // const/4 11n
    ...i11x(0x0f, 4), // return 11x
    ...[GOTO | (0xfe << 8)], // goto -2 10t
    ...[0x29, 0xfff0], // goto/16 20t
    ...[0x02 | (5 << 8), 300], // move/from16 22x
    ...i21(0x38, 6, 4), // if-eqz 21t
    ...i21(CONST16, 7, -5), // const/16 21s
    ...i21(CONST_HIGH16, 8, 0x3fc0), // const/high16 21h
    ...i21(CONST_STRING, 9, 2), // const-string 21c
    ...[0x90 | (1 << 8), 2 | (3 << 8)], // add-int 23x
    ...[0xd8 | (1 << 8), 2 | (0xff << 8)], // add-int/lit8 22b
    ...[0x32 | (1 << 8) | (2 << 12), 6], // if-eq 22t
    ...[0xd0 | (1 << 8) | (2 << 12), 1000], // add-int/lit16 22s
    ...[0x52 | (1 << 8) | (2 << 12), 7], // iget 22c
    ...[0x2a, 0x0000, 0x0001], // goto/32 30t
    ...[0x03, 500, 600], // move/16 32x
    ...i31(CONST, 1, 0x12345678), // const 31i
    ...i31(0x26, 1, 100), // fill-array-data 31t
    ...i31(CONST_STRING_JUMBO, 2, 0x10001), // const-string/jumbo 31c
    ...[INVOKE_STATIC | (5 << 12) | (4 << 8), 9, 0x3210], // invoke-static {v0,v1,v2,v3,v4} 35c
    ...[0x77 | (3 << 8), 9, 20], // invoke-static/range {v20..v22} 3rc
    ...[0xfa | (2 << 12), 3, 0x0010, 4], // invoke-polymorphic {v0,v1} 45cc
    ...[0xfb | (2 << 8), 3, 30, 4], // invoke-polymorphic/range 4rcc
    ...[CONST_WIDE | (1 << 8), 0x5678, 0x1234, 0xbcde, 0x9a], // const-wide 51l
  ];
  const r = decode(stream);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  const got = r.value.map((x) => [x.name, x.format, x.width]);
  assert.deepEqual(got, [
    ["nop", "10x", 1], ["move", "12x", 1], ["const/4", "11n", 1], ["return", "11x", 1], ["goto", "10t", 1],
    ["goto/16", "20t", 2], ["move/from16", "22x", 2], ["if-eqz", "21t", 2], ["const/16", "21s", 2], ["const/high16", "21h", 2],
    ["const-string", "21c", 2], ["add-int", "23x", 2], ["add-int/lit8", "22b", 2], ["if-eq", "22t", 2], ["add-int/lit16", "22s", 2],
    ["iget", "22c", 2], ["goto/32", "30t", 3], ["move/16", "32x", 3], ["const", "31i", 3], ["fill-array-data", "31t", 3],
    ["const-string/jumbo", "31c", 3], ["invoke-static", "35c", 3], ["invoke-static/range", "3rc", 3],
    ["invoke-polymorphic", "45cc", 4], ["invoke-polymorphic/range", "4rcc", 4], ["const-wide", "51l", 5],
  ]);
  // pcs are cumulative code-unit offsets.
  let pc = 0;
  for (const x of r.value) {
    assert.equal(x.pc, pc);
    pc += x.width;
  }
  assert.equal(pc, stream.length);
  const by = (n: string) => r.value.find((x) => x.name === n)!;
  assert.deepEqual(by("move").regs, [1, 2]);
  assert.equal(by("const/4").lit, -2);
  assert.equal(by("goto").branch, -2);
  assert.equal(by("goto/16").branch, -16);
  assert.deepEqual(by("move/from16").regs, [5, 300]);
  assert.equal(by("const/16").lit, -5);
  assert.equal(by("const/high16").lit, 0x3fc0);
  assert.equal(by("const-string").index, 2);
  assert.deepEqual(by("add-int").regs, [1, 2, 3]);
  assert.equal(by("add-int/lit8").lit, -1);
  assert.equal(by("goto/32").branch, 0x10000);
  assert.deepEqual(by("move/16").regs, [500, 600]);
  assert.equal(by("const").lit, 0x12345678);
  assert.equal(by("const-string/jumbo").index, 0x10001);
  assert.deepEqual(by("invoke-static").regs, [0, 1, 2, 3, 4]);
  assert.equal(by("invoke-static").index, 9);
  assert.deepEqual(by("invoke-static/range").regs, [20, 21, 22]);
  assert.deepEqual(by("invoke-polymorphic").regs, [0, 1]);
  assert.equal(by("invoke-polymorphic").index2, 4);
  assert.deepEqual(by("invoke-polymorphic/range").regs, [30, 31]);
  assert.equal(by("const-wide").lit, 0x009abcde12345678n);
});

test("dex-code: payload pseudo-instructions are skipped by their declared size", () => {
  const stream = [
    ...i10x(RETURN_VOID),
    ...i10x(0x00), // alignment nop
    // packed-switch-payload: size=2, first_key, 2 targets -> 4 + 2*2 = 8 units
    0x0100, 2, 0, 0, 1, 0, 2, 0,
    // sparse-switch-payload: size=1, 1 key + 1 target -> 2 + 4*1 = 6 units
    0x0200, 1, 5, 0, 3, 0,
    // fill-array-data-payload: width=1, size=3 bytes -> 4 + ceil(3/2) = 6 units
    0x0300, 1, 3, 0, 0x0201, 0x0003,
    ...i10x(RETURN_VOID),
  ];
  const r = decode(stream);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  assert.deepEqual(r.value.map((x) => [x.name, x.pc, x.width]), [
    ["return-void", 0, 1], ["nop", 1, 1],
    ["packed-switch-payload", 2, 8], ["sparse-switch-payload", 10, 6], ["fill-array-data-payload", 16, 6],
    ["return-void", 22, 1],
  ]);
});

test("dex-code: decoder refusals — unused opcode, truncated instruction, truncated payload, truncated code item", () => {
  const unused = decode([...i10x(0x3e)]);
  assert.equal(unused.ok, false);
  assert.match(unused.ok ? "" : unused.reason, /unused opcode 0x3e/);
  const shortInsn = decode([...i10x(0x00), CONST_STRING]);
  assert.equal(shortInsn.ok, false);
  assert.match(shortInsn.ok ? "" : shortInsn.reason, /const-string.*runs past/);
  const shortPayload = decode([0x0100, 4, 0, 0]);
  assert.equal(shortPayload.ok, false);
  assert.match(shortPayload.ok ? "" : shortPayload.reason, /packed-switch-payload.*runs past/);
  const item = readCodeItem(codeOf([0, 0, 0]).subarray(0, 18), 0);
  assert.equal(item.ok, false);
});

// --- evaluator, end to end through parseDex + codeOff ---

function getNameDex(code: BuiltCode | undefined): { bytes: Uint8Array; codeOff: number | undefined } {
  const b = new DexBuilder();
  b.string("pad0");
  b.string("pad1");
  const m = b.method("Lcom/example/FooModule;", "getName", "Ljava/lang/String;");
  b.string("FooNative"); // index 3
  b.cls("Lcom/example/FooModule;", { virtual: [code === undefined ? { method: m, flags: 0x401 } : { method: m, code }] });
  const bytes = b.build();
  const image = parseDex(bytes);
  const method = image.classes[0]!.methods.find((x) => x.name === "getName")!;
  return { bytes, codeOff: method.codeOff };
}

function nameIndex(bytes: Uint8Array): number {
  return parseDex(bytes).strings.indexOf("FooNative");
}

test("dex-code: getName() const-string return — plain, /jumbo, via move-object and nop", () => {
  for (const shape of ["plain", "jumbo"] as const) {
    const probe = getNameDex({ insns: [0] });
    const s = nameIndex(probe.bytes);
    const insns =
      shape === "plain"
        ? [...i21(CONST_STRING, 0, s), ...i11x(RETURN_OBJECT, 0)]
        : [...i31(CONST_STRING_JUMBO, 2, s), ...i10x(0x00), ...i12x(MOVE_OBJECT, 1, 2), ...i11x(RETURN_OBJECT, 1)];
    const { bytes, codeOff } = getNameDex({ insns, registers: 3, ins: 1 });
    assert.equal(typeof codeOff, "number");
    const r = evalConstStringReturn(bytes, parseDex(bytes), codeOff);
    assert.deepEqual(r, { ok: true, value: "FooNative" }, shape);
  }
});

test("dex-code: getName() refusals — invoke, branch, non-string, unset register, try block, no code item", () => {
  const s = nameIndex(getNameDex({ insns: [0] }).bytes);
  const cases: [string, BuiltCode | undefined, RegExp][] = [
    ["invoke", { insns: [...i21(CONST_STRING, 0, s), INVOKE_STATIC | (1 << 12), 0, 0, ...i11x(MOVE_RESULT, 0), ...i11x(RETURN_OBJECT, 0)] }, /invoke-static/],
    ["branch", { insns: [...i21(CONST_STRING, 0, s), GOTO | (1 << 8), ...i11x(RETURN_OBJECT, 0)] }, /goto/],
    ["null", { insns: [...i11n(CONST4, 0, 0), ...i11x(RETURN_OBJECT, 0)] }, /not a string/],
    ["unset", { insns: [...i21(CONST_STRING, 0, s), ...i11x(RETURN_OBJECT, 1)] }, /v1.*not a known constant/],
    ["try", { insns: [...i21(CONST_STRING, 0, s), ...i11x(RETURN_OBJECT, 0)], withTry: true }, /try/],
    ["fall-off", { insns: [...i21(CONST_STRING, 0, s)] }, /without a return/],
    ["abstract", undefined, /no code item/],
  ];
  for (const [label, code, re] of cases) {
    const { bytes, codeOff } = getNameDex(code);
    const r = evalConstStringReturn(bytes, parseDex(bytes), codeOff);
    assert.equal(r.ok, false, label);
    assert.equal(r.value, null, label);
    assert.match(r.ok ? "" : r.reason, re, label);
  }
});

const BC = "Lcom/example/BuildConfig;";

function clinitDex(build: (f: Record<string, number>, s: (x: string) => number) => number[]): { bytes: Uint8Array; codeOff: number | undefined } {
  const b = new DexBuilder();
  const f: Record<string, number> = {
    DEBUG: b.field(BC, "Z", "DEBUG"),
    APPLICATION_ID: b.field(BC, "Ljava/lang/String;", "APPLICATION_ID"),
    VERSION_CODE: b.field(BC, "I", "VERSION_CODE"),
    BUILD_TIME: b.field(BC, "J", "BUILD_TIME"),
    RATE: b.field(BC, "F", "RATE"),
    RATIO: b.field(BC, "D", "RATIO"),
    NOTHING: b.field(BC, "Ljava/lang/String;", "NOTHING"),
    SEP: b.field(BC, "C", "SEP"),
    SMALL: b.field(BC, "S", "SMALL"),
  };
  const m = b.method(BC, "<clinit>", "V");
  b.method("Ljava/lang/Boolean;", "parseBoolean", "Z", ["Ljava/lang/String;"]);
  const insns = build(f, (x) => b.string(x));
  b.cls(BC, { staticFields: Object.values(f), direct: [{ method: m, code: { insns, registers: 4 } }] });
  const bytes = b.build();
  const method = parseDex(bytes).classes[0]!.methods.find((x) => x.name === "<clinit>")!;
  return { bytes, codeOff: method.codeOff };
}

test("dex-code: BuildConfig <clinit> sput constants are typed by field descriptor; last write wins", () => {
  const { bytes, codeOff } = clinitDex((f, s) => [
    ...i11n(CONST4, 0, 1), ...i21(SPUT_BOOLEAN, 0, f.DEBUG!),
    ...i21(CONST_STRING, 1, s("com.example.app")), ...i21(SPUT_OBJECT, 1, f.APPLICATION_ID!),
    ...i21(CONST16, 0, 41), ...i21(SPUT, 0, f.VERSION_CODE!),
    ...i31(CONST, 0, 42), ...i21(SPUT, 0, f.VERSION_CODE!), // overwrite: last wins
    ...[CONST_WIDE | (2 << 8), 0x5678, 0x1234, 0x0000, 0x0001], ...i21(SPUT_WIDE, 2, f.BUILD_TIME!),
    ...i21(CONST_HIGH16, 0, 0x3fc0), ...i21(SPUT, 0, f.RATE!),
    ...i21(CONST_WIDE_HIGH16, 2, 0x3ff8), ...i21(SPUT_WIDE, 2, f.RATIO!),
    ...i11n(CONST4, 3, 0), ...i21(SPUT_OBJECT, 3, f.NOTHING!),
    ...i21(CONST16, 0, 0x2c), ...i21(SPUT_CHAR, 0, f.SEP!),
    ...i21(CONST_WIDE16, 2, -1), ...i21(CONST16, 0, -7), ...i21(SPUT_SHORT, 0, f.SMALL!),
    ...i10x(RETURN_VOID),
  ]);
  const r = evalClinitStatics(bytes, parseDex(bytes), codeOff);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  const got = Object.fromEntries(r.value.map((x) => [x.field.name, x.value]));
  assert.deepEqual(got, {
    DEBUG: true,
    APPLICATION_ID: "com.example.app",
    VERSION_CODE: 42,
    BUILD_TIME: 0x0001000012345678n,
    RATE: 1.5,
    RATIO: 1.5,
    NOTHING: null,
    SEP: ",",
    SMALL: -7,
  });
  assert.ok(r.value.every((x) => x.field.class === BC));
});

test("dex-code: <clinit> refusals — invoke, branch, type mismatch, unset register, wide half clobbered", () => {
  const cases: [string, Parameters<typeof clinitDex>[0], RegExp][] = [
    ["invoke", (f, s) => [...i21(CONST_STRING, 0, s("true")), INVOKE_STATIC | (1 << 12), 1, 0, ...i11x(MOVE_RESULT, 0), ...i21(SPUT_BOOLEAN, 0, f.DEBUG!), ...i10x(RETURN_VOID)], /invoke-static/],
    ["branch", (f) => [...i11n(CONST4, 0, 1), GOTO | (1 << 8), ...i21(SPUT_BOOLEAN, 0, f.DEBUG!), ...i10x(RETURN_VOID)], /goto/],
    ["mismatch", (f) => [...i11n(CONST4, 0, 1), ...i21(SPUT_BOOLEAN, 0, f.VERSION_CODE!), ...i10x(RETURN_VOID)], /sput-boolean.*VERSION_CODE.*I/],
    ["string-into-int", (f, s) => [...i21(CONST_STRING, 0, s("x")), ...i21(SPUT, 0, f.VERSION_CODE!), ...i10x(RETURN_VOID)], /not a 32-bit constant/],
    ["unset", (f) => [...i21(SPUT_BOOLEAN, 2, f.DEBUG!), ...i10x(RETURN_VOID)], /v2.*not a known constant/],
    ["clobbered", (f) => [...i21(CONST_WIDE16, 0, 5), ...i11n(CONST4, 1, 0), ...i21(SPUT_WIDE, 0, f.BUILD_TIME!), ...i10x(RETURN_VOID)], /v0, which is not a known constant/],
    ["fall-off", (f) => [...i11n(CONST4, 0, 1), ...i21(SPUT_BOOLEAN, 0, f.DEBUG!)], /without a return/],
  ];
  for (const [label, build, re] of cases) {
    const { bytes, codeOff } = clinitDex(build);
    const r = evalClinitStatics(bytes, parseDex(bytes), codeOff);
    assert.equal(r.ok, false, label);
    assert.equal(r.value, null, label);
    assert.match(r.ok ? "" : r.reason, re, label);
  }
});

test("dex-code: parseDex reports codeOff (absent for a method without code); the §L2 6-byte shape still reads", () => {
  const s = nameIndex(getNameDex({ insns: [0] }).bytes);
  const withCode = getNameDex({ insns: [...i21(CONST_STRING, 0, s), ...i11x(RETURN_OBJECT, 0)] });
  const m = parseDex(withCode.bytes).classes[0]!.methods[0]!;
  assert.equal(m.constStringReturn, "FooNative");
  assert.equal(m.codeOff, withCode.codeOff);
  assert.ok((m.codeOff ?? 0) > 0x70);
  assert.equal(getNameDex(undefined).codeOff, undefined);
});
