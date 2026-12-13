// string-array-decode: pure decoder core (docs/specs/passes/36-string-array-decode.md).
//
// Re-implements the WHITELISTED string-array accessor families of
// javascript-obfuscator (encoding none / base64 / rc4, optional rotation
// prelude) from a small structured description that a matcher extracts from
// the bytecode. Nothing from the bundle is ever executed: the only inputs are
// string literals, integers and a tiny arithmetic tree of `parseInt(acc(i,k))`
// terms. Semantics were written from observed behaviour (OBFUSCATION.md),
// including the accessor's index-keyed cache and its reset-on-head-change,
// which the rotation prelude depends on.

/** Lowercase-first alphabet the obfuscator's `atob` replacement uses. */
export const OBF_BASE64_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=";

export type Encoding = "none" | "base64" | "rc4";

/** The rotation prelude's check expression, as a pure arithmetic tree. */
export type CheckExpr =
  | { readonly kind: "num"; readonly value: number }
  | { readonly kind: "parseInt"; readonly index: number; readonly key?: string }
  | { readonly kind: "neg"; readonly e: CheckExpr }
  | { readonly kind: "bin"; readonly op: "+" | "-" | "*" | "/"; readonly l: CheckExpr; readonly r: CheckExpr };

export type Rotation =
  /** `while (true) { try { if (check === target) break; else rot() } catch { rot() } }` */
  | { readonly check: CheckExpr; readonly target: number }
  /** Older fixed-count form: rotate left exactly `count` times. */
  | { readonly count: number };

export interface StringArrayFamily {
  /** The array literal exactly as stored (before the prelude runs). */
  readonly array: readonly string[];
  /** Subtracted from every call's index (`i = i - OFFSET`). */
  readonly offset: number;
  readonly encoding: Encoding;
  readonly rotation?: Rotation;
}

export interface DecodeSite {
  readonly index: number;
  /** rc4 only: the call's second argument. */
  readonly key?: string | undefined;
}

export type SiteRefusal = "index-out-of-range" | "decode-error" | "key-missing" | "key-conflict";
export type FamilyRefusal = "array-too-large" | "rotation-no-match" | "rotation-count-invalid" | "key-missing";

export type SiteResult = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: SiteRefusal };
export type FamilyResult =
  | { readonly ok: true; readonly rotation: number; readonly results: readonly SiteResult[] }
  | { readonly ok: false; readonly reason: FamilyRefusal };

/** Size caps: bounded work regardless of input (decoding is O(len) each). */
export const MAX_ARRAY = 65536;
export const MAX_ENTRY_CHARS = 1 << 20;

/** The obfuscator's base64 step: its `atob` loop (junk chars skipped, `=` is
 *  sextet 64 as observed), each byte `%xx`-escaped, then decodeURIComponent.
 *  Returns null where the real accessor would throw (invalid UTF-8). */
export function obfBase64Decode(str: string): string | null {
  let bytes = "";
  let bc = 0, bs = 0;
  for (let idx = 0; idx < str.length; idx++) {
    const b = OBF_BASE64_ALPHABET.indexOf(str.charAt(idx));
    if (b === -1) continue;
    const t = bc % 4;
    bs = t ? bs * 64 + b : b;
    bc++;
    if (t) bytes += "%" + (255 & (bs >> ((-2 * bc) & 6))).toString(16).padStart(2, "0");
  }
  try { return decodeURIComponent(bytes); } catch { return null; }
}

/** base64 step, then RC4 over UTF-16 code units with `key`. Null on a decode
 *  error or an empty key (the real accessor yields garbage there; we refuse). */
export function rc4Decode(str: string, key: string): string | null {
  if (key.length === 0) return null;
  const data = obfBase64Decode(str);
  if (data === null) return null;
  const s: number[] = [];
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key.charCodeAt(i % key.length)) % 256;
    const t = s[i]!; s[i] = s[j]!; s[j] = t;
  }
  let i = 0; j = 0;
  let out = "";
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) % 256;
    j = (j + s[i]!) % 256;
    const t = s[i]!; s[i] = s[j]!; s[j] = t;
    out += String.fromCharCode(data.charCodeAt(k) ^ s[(s[i]! + s[j]!) % 256]!);
  }
  return out;
}

class DecodeThrow extends Error {}

/** Stateful model of one accessor instance: index-keyed cache, reset when
 *  the (rotated) array's head differs from the last head seen. */
class Accessor {
  private rot = 0;
  private cache = new Map<number, string>();
  private lastHead: string | undefined = undefined;
  private seenHead = false;
  private readonly fam: StringArrayFamily;
  constructor(fam: StringArrayFamily) { this.fam = fam; }

  get rotation(): number { return this.rot; }
  rotate(): void { this.rot = (this.rot + 1) % Math.max(1, this.fam.array.length); }
  at(i: number): string | undefined {
    const n = this.fam.array.length;
    if (!Number.isInteger(i) || i < 0 || i >= n) return undefined;
    return this.fam.array[(i + this.rot) % n];
  }
  cached(index: number): string | undefined {
    return this.cache.get(index - this.fam.offset);
  }

  /** One accessor call; throws DecodeThrow where the real one throws. */
  call(index: number, key: string | undefined): string | undefined {
    const i = index - this.fam.offset;
    const raw = this.at(i);
    if (this.fam.encoding === "none") return raw;
    const head = this.at(0);
    if (!this.seenHead || this.lastHead !== head) { this.cache = new Map(); this.lastHead = head; this.seenHead = true; }
    const hit = this.cache.get(i);
    if (hit !== undefined) return hit;
    if (raw === undefined || raw.length > MAX_ENTRY_CHARS) throw new DecodeThrow();
    let v: string | null;
    if (this.fam.encoding === "base64") v = obfBase64Decode(raw);
    else {
      if (key === undefined) throw new DecodeThrow();
      v = rc4Decode(raw, key);
    }
    if (v === null) throw new DecodeThrow();
    this.cache.set(i, v);
    return v;
  }
}

function evalCheck(e: CheckExpr, acc: Accessor): number {
  switch (e.kind) {
    case "num": return e.value;
    case "neg": return -evalCheck(e.e, acc);
    case "parseInt": {
      const v = acc.call(e.index, e.key);
      return v === undefined ? NaN : Number.parseInt(v);
    }
    case "bin": {
      const l = evalCheck(e.l, acc);
      const r = evalCheck(e.r, acc);
      switch (e.op) {
        case "+": return l + r;
        case "-": return l - r;
        case "*": return l * r;
        case "/": return l / r;
      }
    }
  }
}

function hasEmptyKey(e: CheckExpr): boolean {
  switch (e.kind) {
    case "num": return false;
    case "neg": return hasEmptyKey(e.e);
    case "parseInt": return e.key === "";
    case "bin": return hasEmptyKey(e.l) || hasEmptyKey(e.r);
  }
}

/**
 * Runs the rotation prelude on the model, then decodes every site. Pure and
 * deterministic; never throws on well-typed input.
 */
export function resolveStringArray(fam: StringArrayFamily, sites: readonly DecodeSite[]): FamilyResult {
  const n = fam.array.length;
  if (n > MAX_ARRAY) return { ok: false, reason: "array-too-large" };
  const acc = new Accessor(fam);
  const rot = fam.rotation;
  if (rot && "count" in rot) {
    if (!Number.isInteger(rot.count) || rot.count < 0 || (n === 0 && rot.count > 0)) return { ok: false, reason: "rotation-count-invalid" };
    for (let k = 0; k < rot.count % n; k++) acc.rotate();
  } else if (rot) {
    // An empty rc4 key makes the real accessor produce garbage rather than
    // throw; that is outside the model, so refuse the family.
    if (fam.encoding === "rc4" && hasEmptyKey(rot.check)) return { ok: false, reason: "key-missing" };
    let matched = false;
    // The cycle has length n, but stale-cache states can make a later lap
    // differ from the first; two laps bound the search either way.
    for (let attempt = 0; attempt < 2 * Math.max(1, n); attempt++) {
      try {
        if (evalCheck(rot.check, acc) === rot.target) { matched = true; break; }
      } catch (e) {
        if (!(e instanceof DecodeThrow)) throw e;
      }
      acc.rotate();
    }
    if (!matched) return { ok: false, reason: "rotation-no-match" };
  }

  // Sites: entries cached by the prelude win regardless of key (index-keyed
  // cache). Otherwise a site's result is order-independent only if every site
  // with that index passes the same key.
  const keysByIndex = new Map<number, Set<string | undefined>>();
  for (const s of sites) {
    let set = keysByIndex.get(s.index);
    if (!set) keysByIndex.set(s.index, (set = new Set()));
    set.add(s.key);
  }
  const results = sites.map((s): SiteResult => {
    const i = s.index - fam.offset;
    if (acc.at(i) === undefined) return { ok: false, reason: "index-out-of-range" };
    if (fam.encoding === "none") return { ok: true, value: acc.at(i)! };
    const pre = acc.cached(s.index);
    if (pre !== undefined) return { ok: true, value: pre };
    if (fam.encoding === "rc4") {
      if (s.key === undefined || s.key === "") return { ok: false, reason: "key-missing" };
      if (keysByIndex.get(s.index)!.size > 1) return { ok: false, reason: "key-conflict" };
    }
    const raw = acc.at(i)!;
    if (raw.length > MAX_ENTRY_CHARS) return { ok: false, reason: "decode-error" };
    const v = fam.encoding === "base64" ? obfBase64Decode(raw) : rc4Decode(raw, s.key!);
    return v === null ? { ok: false, reason: "decode-error" } : { ok: true, value: v };
  });
  return { ok: true, rotation: acc.rotation, results };
}
