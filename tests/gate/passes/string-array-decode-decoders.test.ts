// string-array-decode decoder core (docs/specs/passes/36-string-array-decode.md,
// ladder §5.5). Pure unit tests: every input is synthesised here with this
// file's own reference ENCODERS (written from the observed decoder behaviour
// documented in tests/fixtures/OBFUSCATION.md, never from any bundle), and the
// module under test must invert them without executing any code.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OBF_BASE64_ALPHABET,
  obfBase64Decode,
  rc4Decode,
  resolveStringArray,
  type CheckExpr,
  type StringArrayFamily,
} from "../../../src/passes/string-array-decode/decoders.ts";

// ---- reference encoders (test-only) --------------------------------------

/** UTF-8 bytes of `s` via encodeURIComponent, then the obfuscator's
 *  lowercase-first base64 alphabet, no `=` padding. */
function refBase64Encode(s: string): string {
  const pct = encodeURIComponent(s);
  const bytes: number[] = [];
  for (let i = 0; i < pct.length; i++) {
    if (pct[i] === "%") { bytes.push(parseInt(pct.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(pct.charCodeAt(i));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes.length - i;
    const b0 = bytes[i]!, b1 = n > 1 ? bytes[i + 1]! : 0, b2 = n > 2 ? bytes[i + 2]! : 0;
    const v = (b0 << 16) | (b1 << 8) | b2;
    out += OBF_BASE64_ALPHABET[(v >> 18) & 63]! + OBF_BASE64_ALPHABET[(v >> 12) & 63]!;
    if (n > 1) out += OBF_BASE64_ALPHABET[(v >> 6) & 63]!;
    if (n > 2) out += OBF_BASE64_ALPHABET[v & 63]!;
  }
  return out;
}

/** RC4 over UTF-16 code units (an involution), then base64 as above. */
function refRc4Encode(plain: string, key: string): string {
  const s = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key.charCodeAt(i % key.length)) % 256;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  let i = 0; j = 0; let out = "";
  for (let k = 0; k < plain.length; k++) {
    i = (i + 1) % 256; j = (j + s[i]!) % 256;
    [s[i], s[j]] = [s[j]!, s[i]!];
    out += String.fromCharCode(plain.charCodeAt(k) ^ s[(s[i]! + s[j]!) % 256]!);
  }
  return refBase64Encode(out);
}

/** Test-side transcription of the observed `atob`-style loop, used as a
 *  differential oracle for inputs the encoder never produces (`=`, junk). */
function oracleBase64Bytes(str: string): string {
  let out = "";
  for (let bc = 0, bs = 0, b: number, ch: string, idx = 0; (ch = str.charAt(idx++)); ) {
    b = OBF_BASE64_ALPHABET.indexOf(ch);
    if (~b) {
      const t = bc % 4;
      bs = t ? bs * 64 + b : b;
      bc++;
      if (t) out += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
    }
  }
  return out;
}

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x100000000; };
}

const SAMPLES = ["", "a", "ab", "abc", "hello world", "print", "c2:", "café", "日本語", "emoji \u{1F600}!", "tab\tnl\n", "%41 not escaped", "\u0000nul"];
const KEYS = ["*a7L", "mRzB", "x", "7!Ql", "éè", "longer-key-0123456789"];

// ---- primitives -----------------------------------------------------------

test("base64: decodes reference encodings incl. unicode and 0/1/2-byte tails", () => {
  for (const s of SAMPLES) assert.equal(obfBase64Decode(refBase64Encode(s)), s, JSON.stringify(s));
});

test("base64: byte layer matches the observed loop on padding and junk", () => {
  const r = rng(7);
  const pool = OBF_BASE64_ALPHABET + "#!-_ ";
  for (let n = 0; n < 300; n++) {
    let s = "";
    const len = Math.floor(r() * 12);
    for (let i = 0; i < len; i++) s += pool[Math.floor(r() * pool.length)];
    const bytes = oracleBase64Bytes(s);
    let expected: string | null;
    try { expected = decodeURIComponent(Array.from(bytes, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join("")); }
    catch { expected = null; }
    assert.equal(obfBase64Decode(s), expected, JSON.stringify(s));
  }
});

test("base64: invalid UTF-8 is a refusal (null), not a throw", () => {
  // single byte 0xff -> "%ff" -> URIError in the real decoder
  const bad = OBF_BASE64_ALPHABET[0x3f]! + OBF_BASE64_ALPHABET[0x30]!;
  assert.equal(obfBase64Decode(bad), null);
});

test("rc4: inverts the reference encoder for every sample x key", () => {
  for (const s of SAMPLES) for (const k of KEYS) assert.equal(rc4Decode(refRc4Encode(s, k), k), s, `${JSON.stringify(s)} / ${k}`);
});

test("rc4: wrong key does not reproduce the plaintext; empty key refuses", () => {
  assert.notEqual(rc4Decode(refRc4Encode("secret value", "abcd"), "abce"), "secret value");
  assert.equal(rc4Decode(refRc4Encode("x", "k"), ""), null);
});

// ---- whole-family resolution ---------------------------------------------

const rotateLeft = <T>(a: readonly T[], r: number): T[] => a.map((_, i) => a[(i + r) % a.length]!);
const pI = (index: number, key?: string): CheckExpr => ({ kind: "parseInt", index, ...(key !== undefined ? { key } : {}) });
const num = (value: number): CheckExpr => ({ kind: "num", value });
const bin = (op: "+" | "-" | "*" | "/", l: CheckExpr, r: CheckExpr): CheckExpr => ({ kind: "bin", op, l, r });
const neg = (e: CheckExpr): CheckExpr => ({ kind: "neg", e });

/** Builds an obfuscated family the way the tool does: the *intended* array
 *  is rotated RIGHT by `rot`, so the prelude's left rotations restore it. */
function makeFamily(plain: string[], rot: number, offset: number, encoding: "none" | "base64" | "rc4", seed: number) {
  const r = rng(seed);
  const keys = plain.map(() => KEYS[Math.floor(r() * KEYS.length)]!);
  const enc = plain.map((s, i) => encoding === "none" ? s : encoding === "base64" ? refBase64Encode(s) : refRc4Encode(s, keys[i]!));
  const stored = rotateLeft(enc, (plain.length - rot) % plain.length);
  return { stored, keys, k: (i: number) => (encoding === "rc4" ? keys[i] : undefined), offset };
}

test("rotation: check expression finds the rotation and sites decode (rc4, offset)", () => {
  const plain = ["12abc", "7", "print", "c1:", "300xyz", "café", "\u{1F600}", "9", "acc:", "40"];
  for (const rot of [0, 1, 4, 9]) {
    const off = 0x1a3;
    const f = makeFamily(plain, rot, off, "rc4", rot + 1);
    // target = parseInt("12abc")/1 + -parseInt("7")*parseInt("9") + parseInt("300xyz")/ 4 - parseInt("40")
    const check = bin("-", bin("+", bin("+", bin("/", pI(off + 0, f.k(0)), num(1)), bin("*", neg(pI(off + 1, f.k(1))), pI(off + 7, f.k(7)))), bin("/", pI(off + 4, f.k(4)), num(4))), pI(off + 9, f.k(9)));
    const target = 12 / 1 + -7 * 9 + 300 / 4 - 40;
    const fam: StringArrayFamily = { array: f.stored, offset: off, encoding: "rc4", rotation: { check, target } };
    const sites = plain.map((_, i) => ({ index: off + i, key: f.k(i) }));
    const out = resolveStringArray(fam, sites);
    assert.ok(out.ok, JSON.stringify(out));
    assert.deepEqual(out.results.map((x) => (x.ok ? x.value : x.reason)), plain);
  }
});

test("rotation: fixed count form, base64 and none encodings", () => {
  const plain = ["alpha", "beta", "gamma", "über"];
  for (const encoding of ["none", "base64"] as const) {
    const f = makeFamily(plain, 3, 0, encoding, 3);
    const out = resolveStringArray({ array: f.stored, offset: 0, encoding, rotation: { count: 3 } }, plain.map((_, i) => ({ index: i })));
    assert.ok(out.ok);
    assert.equal(out.rotation, 3);
    assert.deepEqual(out.results.map((x) => (x.ok ? x.value : x.reason)), plain);
  }
});

test("rotation: decode errors during the prelude rotate (the try/catch path)", () => {
  // stored[0] is malformed (invalid UTF-8) so rotation 0 throws in the check
  const bad = OBF_BASE64_ALPHABET[0x3f]! + OBF_BASE64_ALPHABET[0x30]!;
  const array = [bad, refBase64Encode("5"), refBase64Encode("x")];
  const out = resolveStringArray({ array, offset: 0, encoding: "base64", rotation: { check: pI(0), target: 5 } }, [{ index: 0 }, { index: 2 }]);
  assert.ok(out.ok);
  assert.equal(out.rotation, 1);
  assert.deepEqual(out.results.map((x) => (x.ok ? x.value : x.reason)), ["5", "decode-error"]);
});

test("refusals: no matching rotation, out-of-range index, missing key, oversize", () => {
  const array = ["a", "b"].map(refBase64Encode);
  const r1 = resolveStringArray({ array, offset: 0, encoding: "base64", rotation: { check: pI(0), target: 42 } }, []);
  assert.deepEqual(r1, { ok: false, reason: "rotation-no-match" });
  const r2 = resolveStringArray({ array, offset: 10, encoding: "base64" }, [{ index: 9 }, { index: 12 }, { index: 10.5 }, { index: 11 }]);
  assert.ok(r2.ok);
  assert.deepEqual(r2.results.map((x) => (x.ok ? x.value : x.reason)), ["index-out-of-range", "index-out-of-range", "index-out-of-range", "b"]);
  const r3 = resolveStringArray({ array: [refRc4Encode("z", "k")], offset: 0, encoding: "rc4" }, [{ index: 0 }]);
  assert.ok(r3.ok);
  assert.deepEqual(r3.results[0], { ok: false, reason: "key-missing" });
  const r4 = resolveStringArray({ array: [], offset: 0, encoding: "none", rotation: { count: 1 } }, []);
  assert.deepEqual(r4, { ok: false, reason: "rotation-count-invalid" });
  const r5 = resolveStringArray({ array: new Array(70000).fill("a"), offset: 0, encoding: "none" }, []);
  assert.deepEqual(r5, { ok: false, reason: "array-too-large" });
});

test("cache: index keyed, so a prelude decode wins over a later different key", () => {
  // The real accessor caches by index only. The prelude decoded index 0 with
  // key "A"; a site asking index 0 with key "B" gets the cached value.
  const array = [refRc4Encode("17", "A"), refRc4Encode("q", "C")];
  const out = resolveStringArray({ array, offset: 0, encoding: "rc4", rotation: { check: pI(0, "A"), target: 17 } }, [{ index: 0, key: "B" }, { index: 1, key: "C" }]);
  assert.ok(out.ok);
  assert.deepEqual(out.results.map((x) => (x.ok ? x.value : x.reason)), ["17", "q"]);
});

test("cache: one index with two keys and no prelude entry is order-dependent -> refuse", () => {
  const array = [refRc4Encode("v", "A")];
  const out = resolveStringArray({ array, offset: 0, encoding: "rc4" }, [{ index: 0, key: "A" }, { index: 0, key: "B" }]);
  assert.ok(out.ok);
  assert.deepEqual(out.results.map((x) => (x.ok ? x.value : x.reason)), ["key-conflict", "key-conflict"]);
});

test("cache: a rotation that leaves arr[0] unchanged keeps stale entries (modelled)", () => {
  // Duplicate head: rotating ["7","7","3"] -> ["7","3","7"] keeps arr[0]==="7",
  // so the accessor's head-change reset does not fire and index 1's value from
  // rotation 0 ("7") is reused at rotation 1 even though arr[1] is now "3".
  const array = ["7", "7", "3"].map(refBase64Encode);
  // target 10 = 7 + 3 is reachable only if index 1 reads "3"; it is cached as "7"
  // at rotation 0 (sum 14), stale at rotation 1 (14), reset at rotation 2
  // (head "3": 3 + 7 = 10).
  const out = resolveStringArray({ array, offset: 0, encoding: "base64", rotation: { check: bin("+", pI(0), pI(1)), target: 10 } }, []);
  assert.ok(out.ok);
  assert.equal(out.rotation, 2);
});

test("purity: inputs are not mutated and results are deterministic", () => {
  const array = Object.freeze(["x", "y", "z"].map(refBase64Encode));
  const fam: StringArrayFamily = Object.freeze({ array, offset: 0, encoding: "base64" as const, rotation: Object.freeze({ count: 2 }) });
  const a = resolveStringArray(fam, [{ index: 0 }]);
  const b = resolveStringArray(fam, [{ index: 0 }]);
  assert.deepEqual(a, b);
  assert.ok(a.ok);
  assert.deepEqual(a.results[0], { ok: true, value: "z" });
});
