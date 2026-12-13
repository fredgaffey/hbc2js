// src/native/dex-code.ts — the standalone DEX method-body reader (spec 27
// §L10). Decodes a `code_item`'s instruction stream at full width (every
// Dalvik instruction format, payload pseudo-instructions walked over by their
// declared sizes) and runs a deliberately tiny constant-flow evaluator for
// exactly two shapes: a method returning a constant string (`getName()`), and
// a straight-line `<clinit>` that `sput`s constants (BuildConfig). Anything
// else is a refusal with a reason, never a guess (§1.4). Not yet wired into
// ingestion.
//
// The opcode -> (name, format) table and the format layouts are written from
// the public AOSP "Dalvik bytecode" and "Dalvik executable instruction
// formats" documentation. No code is copied from any DEX tool.
import type { DexField, DexImage } from "./dex.ts";

/** A result that is either a value or an honest refusal. */
export type DexEval<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: null; readonly reason: string };

const refuse = (reason: string): { ok: false; value: null; reason: string } => ({ ok: false, value: null, reason });

export type DexFormat =
  | "10x" | "12x" | "11n" | "11x" | "10t" | "20t" | "22x" | "21t" | "21s" | "21h" | "21c"
  | "23x" | "22b" | "22t" | "22s" | "22c" | "30t" | "32x" | "31i" | "31t" | "31c"
  | "35c" | "3rc" | "45cc" | "4rcc" | "51l" | "payload";

const WIDTH: Readonly<Record<Exclude<DexFormat, "payload">, number>> = {
  "10x": 1, "12x": 1, "11n": 1, "11x": 1, "10t": 1,
  "20t": 2, "22x": 2, "21t": 2, "21s": 2, "21h": 2, "21c": 2, "23x": 2, "22b": 2, "22t": 2, "22s": 2, "22c": 2,
  "30t": 3, "32x": 3, "31i": 3, "31t": 3, "31c": 3, "35c": 3, "3rc": 3,
  "45cc": 4, "4rcc": 4,
  "51l": 5,
};

/** One decoded instruction. Operand fields are present only where the format
 *  has them: `regs` in operand order (vA, vB, vC / the argument list),
 *  `lit` the sign-extended literal as stored (21h: the raw 16 bits, unshifted;
 *  51l: a bigint), `index` / `index2` pool indices, `branch` the signed
 *  code-unit offset relative to `pc`. */
export interface DexInsn {
  readonly pc: number;
  readonly op: number;
  readonly name: string;
  readonly format: DexFormat;
  readonly width: number;
  readonly regs: readonly number[];
  readonly lit?: number | bigint;
  readonly index?: number;
  readonly index2?: number;
  readonly branch?: number;
}

// --- opcode table (AOSP "Dalvik bytecode" summary table) ---
const OPS: ({ name: string; format: Exclude<DexFormat, "payload"> } | null)[] = new Array(256).fill(null);
function def(start: number, format: Exclude<DexFormat, "payload">, ...names: string[]): void {
  names.forEach((name, i) => {
    OPS[start + i] = { name, format };
  });
}
const kinds7 = ["", "-wide", "-object", "-boolean", "-byte", "-char", "-short"];
const arith = ["add", "sub", "mul", "div", "rem", "and", "or", "xor", "shl", "shr", "ushr"];
const binops = [...arith.map((o) => `${o}-int`), ...arith.map((o) => `${o}-long`), ...["add", "sub", "mul", "div", "rem"].map((o) => `${o}-float`), ...["add", "sub", "mul", "div", "rem"].map((o) => `${o}-double`)];
const invokes = ["invoke-virtual", "invoke-super", "invoke-direct", "invoke-static", "invoke-interface"];
def(0x00, "10x", "nop");
def(0x01, "12x", "move");
def(0x02, "22x", "move/from16");
def(0x03, "32x", "move/16");
def(0x04, "12x", "move-wide");
def(0x05, "22x", "move-wide/from16");
def(0x06, "32x", "move-wide/16");
def(0x07, "12x", "move-object");
def(0x08, "22x", "move-object/from16");
def(0x09, "32x", "move-object/16");
def(0x0a, "11x", "move-result", "move-result-wide", "move-result-object", "move-exception");
def(0x0e, "10x", "return-void");
def(0x0f, "11x", "return", "return-wide", "return-object");
def(0x12, "11n", "const/4");
def(0x13, "21s", "const/16");
def(0x14, "31i", "const");
def(0x15, "21h", "const/high16");
def(0x16, "21s", "const-wide/16");
def(0x17, "31i", "const-wide/32");
def(0x18, "51l", "const-wide");
def(0x19, "21h", "const-wide/high16");
def(0x1a, "21c", "const-string");
def(0x1b, "31c", "const-string/jumbo");
def(0x1c, "21c", "const-class");
def(0x1d, "11x", "monitor-enter", "monitor-exit");
def(0x1f, "21c", "check-cast");
def(0x20, "22c", "instance-of");
def(0x21, "12x", "array-length");
def(0x22, "21c", "new-instance");
def(0x23, "22c", "new-array");
def(0x24, "35c", "filled-new-array");
def(0x25, "3rc", "filled-new-array/range");
def(0x26, "31t", "fill-array-data");
def(0x27, "11x", "throw");
def(0x28, "10t", "goto");
def(0x29, "20t", "goto/16");
def(0x2a, "30t", "goto/32");
def(0x2b, "31t", "packed-switch", "sparse-switch");
def(0x2d, "23x", "cmpl-float", "cmpg-float", "cmpl-double", "cmpg-double", "cmp-long");
def(0x32, "22t", "if-eq", "if-ne", "if-lt", "if-ge", "if-gt", "if-le");
def(0x38, "21t", "if-eqz", "if-nez", "if-ltz", "if-gez", "if-gtz", "if-lez");
def(0x44, "23x", ...kinds7.map((k) => `aget${k}`), ...kinds7.map((k) => `aput${k}`));
def(0x52, "22c", ...kinds7.map((k) => `iget${k}`), ...kinds7.map((k) => `iput${k}`));
def(0x60, "21c", ...kinds7.map((k) => `sget${k}`), ...kinds7.map((k) => `sput${k}`));
def(0x6e, "35c", ...invokes);
def(0x74, "3rc", ...invokes.map((n) => `${n}/range`));
def(0x7b, "12x",
  "neg-int", "not-int", "neg-long", "not-long", "neg-float", "neg-double",
  "int-to-long", "int-to-float", "int-to-double", "long-to-int", "long-to-float", "long-to-double",
  "float-to-int", "float-to-long", "float-to-double", "double-to-int", "double-to-long", "double-to-float",
  "int-to-byte", "int-to-char", "int-to-short");
def(0x90, "23x", ...binops);
def(0xb0, "12x", ...binops.map((n) => `${n}/2addr`));
def(0xd0, "22s", "add-int/lit16", "rsub-int", "mul-int/lit16", "div-int/lit16", "rem-int/lit16", "and-int/lit16", "or-int/lit16", "xor-int/lit16");
def(0xd8, "22b", ...arith.map((o) => (o === "sub" ? "rsub-int/lit8" : `${o}-int/lit8`)));
def(0xfa, "45cc", "invoke-polymorphic");
def(0xfb, "4rcc", "invoke-polymorphic/range");
def(0xfc, "35c", "invoke-custom");
def(0xfd, "3rc", "invoke-custom/range");
def(0xfe, "21c", "const-method-handle", "const-method-type");

/** The `code_item` header + its instruction units (spec 27 §L10). */
export interface DexCodeItem {
  readonly offset: number;
  readonly registersSize: number;
  readonly insSize: number;
  readonly outsSize: number;
  readonly triesSize: number;
  readonly debugInfoOff: number;
  readonly insns: Uint16Array;
}

export function readCodeItem(bytes: Uint8Array, off: number): DexEval<DexCodeItem> {
  if (!Number.isInteger(off) || off < 0 || off + 16 > bytes.length) return refuse(`code_item at 0x${off.toString(16)} runs past end of dex`);
  const u16 = (o: number): number => bytes[o]! | (bytes[o + 1]! << 8);
  const u32 = (o: number): number => (u16(o) | (u16(o + 2) << 16)) >>> 0;
  const insnsSize = u32(off + 12);
  if (off + 16 + 2 * insnsSize > bytes.length) return refuse(`code_item at 0x${off.toString(16)}: ${insnsSize} code units run past end of dex`);
  const insns = new Uint16Array(insnsSize);
  for (let i = 0; i < insnsSize; i++) insns[i] = u16(off + 16 + 2 * i);
  return {
    ok: true,
    value: { offset: off, registersSize: u16(off), insSize: u16(off + 2), outsSize: u16(off + 4), triesSize: u16(off + 6), debugInfoOff: u32(off + 8), insns },
  };
}

const s8 = (v: number): number => (v << 24) >> 24;
const s16 = (v: number): number => (v << 16) >> 16;

function payloadWidth(u: Uint16Array, pc: number): { name: string; width: number } | null | "short" {
  const ident = u[pc]!;
  if (ident !== 0x0100 && ident !== 0x0200 && ident !== 0x0300) return null;
  if (ident === 0x0300 && pc + 4 > u.length) return "short";
  if (pc + 2 > u.length) return "short";
  const size = u[pc + 1]!;
  if (ident === 0x0100) return { name: "packed-switch-payload", width: 4 + 2 * size };
  if (ident === 0x0200) return { name: "sparse-switch-payload", width: 2 + 4 * size };
  const elementWidth = u[pc + 1]!;
  const count = (u[pc + 2]! | (u[pc + 3]! << 16)) >>> 0;
  return { name: "fill-array-data-payload", width: 4 + Math.ceil((elementWidth * count) / 2) };
}

/** Linear, full-width decode of an instruction stream. Refuses on an unused
 *  opcode or any instruction/payload that runs past the end. */
export function decodeInsns(u: Uint16Array): DexEval<DexInsn[]> {
  const out: DexInsn[] = [];
  let pc = 0;
  while (pc < u.length) {
    const cu = u[pc]!;
    const op = cu & 0xff;
    if (op === 0x00) {
      const p = payloadWidth(u, pc);
      if (p === "short") return refuse(`payload at pc ${pc} runs past end of code`);
      if (p !== null) {
        if (pc + p.width > u.length) return refuse(`${p.name} at pc ${pc} runs past end of code (${p.width} units)`);
        out.push({ pc, op, name: p.name, format: "payload", width: p.width, regs: [] });
        pc += p.width;
        continue;
      }
    }
    const info = OPS[op];
    if (info === null || info === undefined) return refuse(`unused opcode 0x${op.toString(16).padStart(2, "0")} at pc ${pc}`);
    const width = WIDTH[info.format];
    if (pc + width > u.length) return refuse(`${info.name} at pc ${pc} runs past end of code`);
    const AA = cu >> 8;
    const A = (cu >> 8) & 0xf;
    const B = cu >> 12;
    const w1 = width > 1 ? u[pc + 1]! : 0;
    const w2 = width > 2 ? u[pc + 2]! : 0;
    const w32 = (w1 | (w2 << 16)) | 0;
    const base = { pc, op, name: info.name, format: info.format, width };
    let insn: DexInsn;
    switch (info.format) {
      case "10x": insn = { ...base, regs: [] }; break;
      case "12x": insn = { ...base, regs: [A, B] }; break;
      case "11n": insn = { ...base, regs: [A], lit: (B << 28) >> 28 }; break;
      case "11x": insn = { ...base, regs: [AA] }; break;
      case "10t": insn = { ...base, regs: [], branch: s8(AA) }; break;
      case "20t": insn = { ...base, regs: [], branch: s16(w1) }; break;
      case "22x": insn = { ...base, regs: [AA, w1] }; break;
      case "21t": insn = { ...base, regs: [AA], branch: s16(w1) }; break;
      case "21s": insn = { ...base, regs: [AA], lit: s16(w1) }; break;
      case "21h": insn = { ...base, regs: [AA], lit: s16(w1) }; break;
      case "21c": insn = { ...base, regs: [AA], index: w1 }; break;
      case "23x": insn = { ...base, regs: [AA, w1 & 0xff, w1 >> 8] }; break;
      case "22b": insn = { ...base, regs: [AA, w1 & 0xff], lit: s8(w1 >> 8) }; break;
      case "22t": insn = { ...base, regs: [A, B], branch: s16(w1) }; break;
      case "22s": insn = { ...base, regs: [A, B], lit: s16(w1) }; break;
      case "22c": insn = { ...base, regs: [A, B], index: w1 }; break;
      case "30t": insn = { ...base, regs: [], branch: w32 }; break;
      case "32x": insn = { ...base, regs: [w1, w2] }; break;
      case "31i": insn = { ...base, regs: [AA], lit: w32 }; break;
      case "31t": insn = { ...base, regs: [AA], branch: w32 }; break;
      case "31c": insn = { ...base, regs: [AA], index: w32 >>> 0 }; break;
      case "35c":
      case "45cc": {
        const count = B;
        if (count > 5) return refuse(`${info.name} at pc ${pc} has argument count ${count} > 5`);
        const all = [w2 & 0xf, (w2 >> 4) & 0xf, (w2 >> 8) & 0xf, w2 >> 12, A];
        insn = { ...base, regs: all.slice(0, count), index: w1, ...(info.format === "45cc" ? { index2: u[pc + 3]! } : {}) };
        break;
      }
      case "3rc":
      case "4rcc":
        insn = { ...base, regs: Array.from({ length: AA }, (_, i) => w2 + i), index: w1, ...(info.format === "4rcc" ? { index2: u[pc + 3]! } : {}) };
        break;
      case "51l": {
        let v = 0n;
        for (let i = 4; i >= 1; i--) v = (v << 16n) | BigInt(u[pc + i]!);
        insn = { ...base, regs: [AA], lit: BigInt.asIntN(64, v) };
        break;
      }
    }
    out.push(insn);
    pc += width;
  }
  return { ok: true, value: out };
}

// --- the constant-flow evaluator (two shapes only) ---

type Reg = { k: "n"; bits: number } | { k: "w"; bits: bigint } | { k: "s"; v: string } | { k: "wh" };
export type DexConstValue = string | number | boolean | bigint | null;

class Regs {
  private readonly m = new Map<number, Reg>();
  get(r: number): Reg | undefined {
    return this.m.get(r);
  }
  private clear(r: number): void {
    const prev = this.m.get(r - 1);
    if (prev?.k === "w") this.m.delete(r - 1);
    const cur = this.m.get(r);
    if (cur?.k === "w") this.m.delete(r + 1);
    this.m.delete(r);
  }
  setNarrow(r: number, v: Reg): void {
    this.clear(r);
    this.m.set(r, v);
  }
  setWide(r: number, bits: bigint): void {
    this.clear(r);
    this.clear(r + 1);
    this.m.set(r, { k: "w", bits: BigInt.asIntN(64, bits) });
    this.m.set(r + 1, { k: "wh" });
  }
}

type Step = "continue" | { done: true } | { refuse: string };

/** Shared straight-line constant moves. Returns null when `insn` is not one. */
function constStep(insn: DexInsn, regs: Regs, image: Pick<DexImage, "strings">): Step | null {
  const [a, b] = insn.regs;
  const lit = typeof insn.lit === "number" ? insn.lit : 0;
  switch (insn.name) {
    case "nop":
      return "continue";
    case "const/4":
    case "const/16":
    case "const":
      regs.setNarrow(a!, { k: "n", bits: lit | 0 });
      return "continue";
    case "const/high16":
      regs.setNarrow(a!, { k: "n", bits: (lit << 16) | 0 });
      return "continue";
    case "const-wide/16":
    case "const-wide/32":
      regs.setWide(a!, BigInt(lit));
      return "continue";
    case "const-wide":
      regs.setWide(a!, insn.lit as bigint);
      return "continue";
    case "const-wide/high16":
      regs.setWide(a!, BigInt(lit) << 48n);
      return "continue";
    case "const-string":
    case "const-string/jumbo": {
      const s = image.strings[insn.index!];
      if (s === undefined) return { refuse: `${insn.name} at pc ${insn.pc} names string ${insn.index}, out of range` };
      regs.setNarrow(a!, { k: "s", v: s });
      return "continue";
    }
    case "move":
    case "move/from16":
    case "move/16":
    case "move-object":
    case "move-object/from16":
    case "move-object/16": {
      const src = regs.get(b!);
      if (src === undefined || src.k === "w" || src.k === "wh") return { refuse: `${insn.name} at pc ${insn.pc} reads v${b}, which is not a known constant` };
      regs.setNarrow(a!, src);
      return "continue";
    }
    case "move-wide":
    case "move-wide/from16":
    case "move-wide/16": {
      const src = regs.get(b!);
      if (src?.k !== "w") return { refuse: `${insn.name} at pc ${insn.pc} reads v${b}, which is not a known constant` };
      regs.setWide(a!, src.bits);
      return "continue";
    }
  }
  return null;
}

function prepare(bytes: Uint8Array, codeOff: number | undefined): DexEval<{ item: DexCodeItem; insns: DexInsn[] }> {
  if (codeOff === undefined || codeOff === 0) return refuse("method has no code item (abstract or native)");
  const item = readCodeItem(bytes, codeOff);
  if (!item.ok) return item;
  if (item.value.triesSize !== 0) return refuse(`method has ${item.value.triesSize} try block(s); only straight-line bodies are evaluated`);
  const insns = decodeInsns(item.value.insns);
  if (!insns.ok) return insns;
  for (const i of insns.value) {
    for (const r of i.regs) {
      const wide = i.name.includes("-wide") && r === i.regs[0] && i.format !== "35c";
      if (r + (wide ? 1 : 0) >= item.value.registersSize && i.format !== "payload") {
        return refuse(`${i.name} at pc ${i.pc} names v${r}, beyond registers_size ${item.value.registersSize}`);
      }
    }
  }
  return { ok: true, value: { item: item.value, insns: insns.value } };
}

/** `getName()`-style: a straight-line body of const-string[/jumbo],
 *  move-object, nop, ending in `return-object` of a register holding a
 *  string. Anything else is refused (spec 27 §L10). */
export function evalConstStringReturn(bytes: Uint8Array, image: Pick<DexImage, "strings">, codeOff: number | undefined): DexEval<string> {
  const p = prepare(bytes, codeOff);
  if (!p.ok) return p;
  const regs = new Regs();
  for (const insn of p.value.insns) {
    if (insn.name === "return-object") {
      const r = regs.get(insn.regs[0]!);
      if (r === undefined) return refuse(`return-object at pc ${insn.pc} reads v${insn.regs[0]}, which is not a known constant`);
      if (r.k !== "s") return refuse(`return-object at pc ${insn.pc} returns a constant that is not a string`);
      return { ok: true, value: r.v };
    }
    const step = constStep(insn, regs, image);
    if (step === null) return refuse(`${insn.name} at pc ${insn.pc} is outside the const-string-return shape`);
    if (step !== "continue" && "refuse" in step) return refuse(step.refuse);
  }
  return refuse("body ends without a return");
}

export interface DexStaticAssignment {
  readonly fieldIndex: number;
  readonly field: DexField;
  readonly value: DexConstValue;
}

const SPUT_TYPES: Readonly<Record<string, readonly string[]>> = {
  sput: ["I", "F"],
  "sput-wide": ["J", "D"],
  "sput-object": ["L", "["],
  "sput-boolean": ["Z"],
  "sput-byte": ["B"],
  "sput-char": ["C"],
  "sput-short": ["S"],
};

/** BuildConfig-style `<clinit>`: a straight-line body of constant loads,
 *  moves and `sput*` ending in `return-void`. Values are typed by the field
 *  descriptor; the last write to a field wins. Refuses the whole method on
 *  any other instruction (a partial answer could be overwritten later). */
export function evalClinitStatics(
  bytes: Uint8Array,
  image: Pick<DexImage, "strings" | "fields">,
  codeOff: number | undefined,
): DexEval<DexStaticAssignment[]> {
  const p = prepare(bytes, codeOff);
  if (!p.ok) return p;
  const regs = new Regs();
  const out = new Map<number, DexStaticAssignment>();
  for (const insn of p.value.insns) {
    if (insn.name === "return-void") return { ok: true, value: [...out.values()] };
    const allowed = SPUT_TYPES[insn.name];
    if (allowed !== undefined) {
      const field = image.fields[insn.index!];
      if (field === undefined) return refuse(`${insn.name} at pc ${insn.pc} names field ${insn.index}, out of range`);
      const key = `${field.class}->${field.name}:${field.type}`;
      if (!allowed.includes(field.type[0]!) || (field.type.length > 1 && !"L[".includes(field.type[0]!))) {
        return refuse(`${insn.name} into ${key} does not match the field type`);
      }
      const r = regs.get(insn.regs[0]!);
      if (r === undefined) return refuse(`${insn.name} at pc ${insn.pc} reads v${insn.regs[0]}, which is not a known constant`);
      let value: DexConstValue;
      const t = field.type[0]!;
      if (insn.name === "sput-wide") {
        if (r.k !== "w") return refuse(`${insn.name} at pc ${insn.pc}: v${insn.regs[0]} is not a 64-bit constant`);
        if (t === "J") value = r.bits;
        else {
          const dv = new DataView(new ArrayBuffer(8));
          dv.setBigInt64(0, r.bits);
          value = dv.getFloat64(0);
        }
      } else if (insn.name === "sput-object") {
        if (r.k === "s") value = r.v;
        else if (r.k === "n" && r.bits === 0) value = null;
        else return refuse(`${insn.name} at pc ${insn.pc}: v${insn.regs[0]} is not a string or null constant`);
      } else {
        if (r.k !== "n") return refuse(`${insn.name} at pc ${insn.pc}: v${insn.regs[0]} is not a 32-bit constant`);
        const bits = r.bits;
        if (t === "Z") value = bits !== 0;
        else if (t === "B") value = s8(bits);
        else if (t === "S") value = s16(bits);
        else if (t === "C") value = String.fromCharCode(bits & 0xffff);
        else if (t === "F") {
          const dv = new DataView(new ArrayBuffer(4));
          dv.setInt32(0, bits);
          value = dv.getFloat32(0);
        } else value = bits;
      }
      out.delete(insn.index!); // re-insert so order reflects the final write
      out.set(insn.index!, { fieldIndex: insn.index!, field, value });
      continue;
    }
    const step = constStep(insn, regs, image);
    if (step === null) return refuse(`${insn.name} at pc ${insn.pc} is outside the <clinit> constant-sput shape`);
    if (step !== "continue" && "refuse" in step) return refuse(step.refuse);
  }
  return refuse("body ends without a return");
}
