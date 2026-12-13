// tests/support/dex-builder.ts — assembles small, synthetic, well-formed DEX
// images for unit tests (spec 27 §L10). Layout per the public AOSP
// `dex-format` documentation; written for tests, never shipped. Pools are kept
// in insertion order (the real format sorts them; `parseDex` does not care).

export interface BuiltCode {
  /** Instruction stream as 16-bit code units. */
  readonly insns: readonly number[];
  readonly registers?: number;
  readonly ins?: number;
  /** Emit one try_item covering the whole stream (catch-all handler). */
  readonly withTry?: boolean;
}

interface ClassSpec {
  readonly type: number;
  readonly superType: number | null;
  readonly staticFields: number[];
  /** `static_values` encoded_array entries (strings or null), positionally
   *  matching the first N sorted static fields; absent = no array. */
  readonly staticValues?: readonly (string | null)[];
  readonly direct: { method: number; flags: number; code?: BuiltCode }[];
  readonly virtual: { method: number; flags: number; code?: BuiltCode }[];
}

const ACC_PUBLIC = 0x1;
const ACC_STATIC = 0x8;
const ACC_FINAL = 0x10;
const ACC_CONSTRUCTOR = 0x10000;

class Bytes {
  readonly out: number[] = [];
  u1(v: number): void {
    this.out.push(v & 0xff);
  }
  u2(v: number): void {
    this.u1(v);
    this.u1(v >>> 8);
  }
  u4(v: number): void {
    this.u2(v & 0xffff);
    this.u2(v >>> 16);
  }
  uleb(v: number): void {
    let x = v >>> 0;
    do {
      let byte = x & 0x7f;
      x >>>= 7;
      if (x !== 0) byte |= 0x80;
      this.u1(byte);
    } while (x !== 0);
  }
  align4(): void {
    while (this.out.length % 4 !== 0) this.u1(0);
  }
}

export class DexBuilder {
  private readonly strings: string[] = [];
  private readonly types: number[] = [];
  private readonly protos: { shorty: number; ret: number; params: number[] }[] = [];
  private readonly fields: { cls: number; type: number; name: number }[] = [];
  private readonly methods: { cls: number; proto: number; name: number }[] = [];
  private readonly classes: ClassSpec[] = [];

  /** Index of `s` in the string pool (added on first use). */
  string(s: string): number {
    const i = this.strings.indexOf(s);
    if (i >= 0) return i;
    this.strings.push(s);
    return this.strings.length - 1;
  }

  type(descriptor: string): number {
    const s = this.string(descriptor);
    const i = this.types.indexOf(s);
    if (i >= 0) return i;
    this.types.push(s);
    return this.types.length - 1;
  }

  private proto(ret: string, params: readonly string[]): number {
    const short = (d: string): string => (d.startsWith("L") || d.startsWith("[") ? "L" : d);
    const shorty = this.string(short(ret) + params.map(short).join(""));
    const p = { shorty, ret: this.type(ret), params: params.map((d) => this.type(d)) };
    this.protos.push(p);
    return this.protos.length - 1;
  }

  field(cls: string, type: string, name: string): number {
    this.fields.push({ cls: this.type(cls), type: this.type(type), name: this.string(name) });
    return this.fields.length - 1;
  }

  method(cls: string, name: string, ret: string, params: readonly string[] = []): number {
    this.methods.push({ cls: this.type(cls), proto: this.proto(ret, params), name: this.string(name) });
    return this.methods.length - 1;
  }

  /** Declare a class. `staticFields` / method indices must come from
   *  `field()` / `method()` on this builder. */
  cls(
    name: string,
    opts: {
      staticFields?: number[];
      superName?: string;
      staticValues?: readonly (string | null)[];
      direct?: { method: number; code?: BuiltCode; flags?: number }[];
      virtual?: { method: number; code?: BuiltCode; flags?: number }[];
    },
  ): void {
    this.classes.push({
      type: this.type(name),
      superType: this.type(opts.superName ?? "Ljava/lang/Object;"),
      staticFields: [...(opts.staticFields ?? [])].sort((a, b) => a - b),
      ...(opts.staticValues === undefined ? {} : { staticValues: opts.staticValues.map((v) => {
        if (v !== null) this.string(v); // intern before the pools are laid out
        return v;
      }) }),
      direct: [...(opts.direct ?? [])].map((d) => ({ flags: ACC_STATIC, ...d })).sort((a, b) => a.method - b.method),
      virtual: [...(opts.virtual ?? [])].map((d) => ({ flags: ACC_PUBLIC, ...d })).sort((a, b) => a.method - b.method),
    });
  }

  build(): Uint8Array {
    const HEADER = 0x70;
    const stringIdsOff = HEADER;
    const typeIdsOff = stringIdsOff + 4 * this.strings.length;
    const protoIdsOff = typeIdsOff + 4 * this.types.length;
    const fieldIdsOff = protoIdsOff + 12 * this.protos.length;
    const methodIdsOff = fieldIdsOff + 8 * this.fields.length;
    const classDefsOff = methodIdsOff + 8 * this.methods.length;
    const dataOff = classDefsOff + 32 * this.classes.length;

    // Data section, written with absolute offsets known from dataOff.
    const d = new Bytes();
    const at = (): number => dataOff + d.out.length;
    const stringDataOff: number[] = [];
    for (const s of this.strings) {
      stringDataOff.push(at());
      d.uleb(s.length);
      for (const ch of s) {
        const c = ch.charCodeAt(0);
        if (c === 0 || c > 0x7f) throw new Error("dex-builder: ASCII strings only");
        d.u1(c);
      }
      d.u1(0);
    }
    const protoParamsOff: number[] = [];
    for (const p of this.protos) {
      if (p.params.length === 0) {
        protoParamsOff.push(0);
        continue;
      }
      d.align4();
      protoParamsOff.push(at());
      d.u4(p.params.length);
      for (const t of p.params) d.u2(t);
    }
    const codeOffs = new Map<BuiltCode, number>();
    for (const c of this.classes) {
      for (const m of [...c.direct, ...c.virtual]) {
        if (m.code === undefined) continue;
        d.align4();
        codeOffs.set(m.code, at());
        const insns = m.code.insns;
        d.u2(m.code.registers ?? 16);
        d.u2(m.code.ins ?? 0);
        d.u2(0); // outs
        d.u2(m.code.withTry === true ? 1 : 0);
        d.u4(0); // debug_info_off
        d.u4(insns.length);
        for (const cu of insns) d.u2(cu);
        if (m.code.withTry === true) {
          if (insns.length % 2 === 1) d.u2(0); // padding
          d.u4(0); // start_addr
          d.u2(insns.length); // insn_count
          d.u2(1); // handler_off (past the list's size uleb)
          d.uleb(1); // encoded_catch_handler_list.size
          d.u1(0); // sleb 0: catch-all only
          d.uleb(0); // catch_all_addr
        }
      }
    }
    // static_values: encoded_array of VALUE_STRING (0x17, arg = byte count - 1,
    // little-endian string index) or VALUE_NULL (0x1e, no payload).
    const staticValuesOffs: number[] = [];
    for (const c of this.classes) {
      if (c.staticValues === undefined) {
        staticValuesOffs.push(0);
        continue;
      }
      staticValuesOffs.push(at());
      d.uleb(c.staticValues.length);
      for (const v of c.staticValues) {
        if (v === null) {
          d.u1(0x1e);
          continue;
        }
        let idx = this.strings.indexOf(v);
        const bytes: number[] = [];
        do {
          bytes.push(idx & 0xff);
          idx >>>= 8;
        } while (idx !== 0);
        d.u1(((bytes.length - 1) << 5) | 0x17);
        for (const x of bytes) d.u1(x);
      }
    }
    const classDataOffs: number[] = [];
    for (const c of this.classes) {
      classDataOffs.push(at());
      d.uleb(c.staticFields.length);
      d.uleb(0);
      d.uleb(c.direct.length);
      d.uleb(c.virtual.length);
      let prev = 0;
      for (const f of c.staticFields) {
        d.uleb(f - prev);
        prev = f;
        d.uleb(ACC_PUBLIC | ACC_STATIC | ACC_FINAL);
      }
      for (const list of [c.direct, c.virtual]) {
        prev = 0;
        for (const m of list) {
          d.uleb(m.method - prev);
          prev = m.method;
          const name = this.strings[this.methods[m.method]!.name];
          d.uleb(m.flags | (name === "<clinit>" ? ACC_CONSTRUCTOR : 0));
          d.uleb(m.code === undefined ? 0 : codeOffs.get(m.code)!);
        }
      }
    }

    const fileSize = dataOff + d.out.length;
    const h = new Bytes();
    for (const c of [0x64, 0x65, 0x78, 0x0a, 0x30, 0x33, 0x35, 0x00]) h.u1(c);
    h.u4(0); // checksum (reported, not verified)
    for (let i = 0; i < 20; i++) h.u1(0); // signature
    h.u4(fileSize);
    h.u4(HEADER);
    h.u4(0x12345678);
    h.u4(0); // link_size
    h.u4(0); // link_off
    h.u4(0); // map_off (not read by parseDex)
    for (const [size, off] of [
      [this.strings.length, stringIdsOff],
      [this.types.length, typeIdsOff],
      [this.protos.length, protoIdsOff],
      [this.fields.length, fieldIdsOff],
      [this.methods.length, methodIdsOff],
      [this.classes.length, classDefsOff],
    ] as const) {
      h.u4(size);
      h.u4(size === 0 ? 0 : off);
    }
    h.u4(d.out.length);
    h.u4(dataOff);
    if (h.out.length !== HEADER) throw new Error(`dex-builder: header is ${h.out.length} bytes`);
    for (const o of stringDataOff) h.u4(o);
    for (const t of this.types) h.u4(t);
    this.protos.forEach((p, i) => {
      h.u4(p.shorty);
      h.u4(p.ret);
      h.u4(protoParamsOff[i]!);
    });
    for (const f of this.fields) {
      h.u2(f.cls);
      h.u2(f.type);
      h.u4(f.name);
    }
    for (const m of this.methods) {
      h.u2(m.cls);
      h.u2(m.proto);
      h.u4(m.name);
    }
    this.classes.forEach((c, i) => {
      h.u4(c.type);
      h.u4(ACC_PUBLIC);
      h.u4(c.superType ?? 0xffffffff);
      h.u4(0); // interfaces
      h.u4(0xffffffff); // source_file
      h.u4(0); // annotations
      h.u4(classDataOffs[i]!);
      h.u4(staticValuesOffs[i]!); // static_values
    });
    if (h.out.length !== dataOff) throw new Error("dex-builder: id tables misaligned");
    return Uint8Array.from([...h.out, ...d.out]);
  }
}
