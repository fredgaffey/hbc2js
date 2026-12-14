// T08 (crawler build plan §4): the coverage bitmap run-length codec (src/crawl/shared/rle.js, shared
// with the Hermes prelude; typed via src/crawl/coverage/rle.ts) and the coverage/1 `covered` check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeBits, decodeBits, rleLength, rleCount, rleError } from "../../../src/crawl/coverage/rle.ts";
import { validateCoverage } from "../../../src/crawl/schema.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("rle: fixed cases encode to the documented strings", () => {
  assert.equal(encodeBits([]), "");
  assert.equal(encodeBits([0, 0, 0]), "3");
  assert.equal(encodeBits([1, 1]), "0,2");
  assert.equal(encodeBits([1, 0]), "0,1,1");
  assert.equal(encodeBits([0, 1, 0, 1]), "1,1,1,1");
  assert.equal(encodeBits([1, 0, 1, 0, 1]), "0,1,1,1,1,1");
  assert.equal(encodeBits(new Uint8Array([0, 0, 1, 1, 1])), "2,3");
  assert.deepEqual(decodeBits(""), []);
  assert.deepEqual(decodeBits("0,2"), [1, 1]);
  assert.deepEqual(decodeBits("2,3"), [0, 0, 1, 1, 1]);
});

test("rle: seeded property round-trip over random bitmaps (incl. empty, all-ones, all-zeros, alternating)", () => {
  const rnd = mulberry32(1214);
  const cases: number[][] = [[], [0], [1]];
  for (const n of [1, 2, 7, 64, 1000]) {
    cases.push(Array(n).fill(1), Array(n).fill(0), Array.from({ length: n }, (_, i) => i & 1), Array.from({ length: n }, (_, i) => 1 - (i & 1)));
  }
  for (let k = 0; k < 500; k++) {
    const n = Math.floor(rnd() * 400);
    const density = [0.01, 0.5, 0.99, rnd()][k % 4]!;
    cases.push(Array.from({ length: n }, () => (rnd() < density ? 1 : 0)));
  }
  for (const bits of cases) {
    const s = encodeBits(bits);
    assert.deepEqual(decodeBits(s), bits, `round-trip ${s}`);
    assert.equal(encodeBits(decodeBits(s)), s, "canonical");
    assert.equal(rleError(s, bits.length), null);
    assert.equal(rleLength(s), bits.length);
    assert.equal(rleCount(s), bits.reduce((a, b) => a + b, 0));
    assert.match(s, /^$|^(0|[1-9][0-9]*)(,[1-9][0-9]*)*$/);
  }
});

test("rle: non-canonical or malformed strings are rejected", () => {
  for (const bad of ["0", "0,0", "1,0,1", "2,0", "a", "1,", ",1", "01", "-1", "1, 2", "1.5", " 1"]) {
    assert.notEqual(rleError(bad, null), null, JSON.stringify(bad));
    assert.throws(() => decodeBits(bad), /rle/, JSON.stringify(bad));
  }
  assert.match(rleError("2,3", 4) ?? "", /length 5.*4/);
});

test("coverage/1 validator checks `covered` is canonical RLE of functionCount bits", () => {
  const doc = {
    schema: "coverage/1", original: { sha256: "a".repeat(64) }, functionCount: 2, hbcFunctionCount: null,
    map: [
      { id: 0, start: 0, end: 5, name: "f", metroModuleId: 3, hbcFunctionId: null },
      { id: 1, start: 6, end: 9, name: null, metroModuleId: null, hbcFunctionId: null },
    ],
    covered: "0,1,1",
  };
  assert.deepEqual(validateCoverage(doc), []);
  assert.notDeepEqual(validateCoverage({ ...doc, covered: "1:1,1:0" }), []);
  assert.notDeepEqual(validateCoverage({ ...doc, covered: "0,3" }), []);
  assert.deepEqual(validateCoverage({ ...doc, covered: "2" }), []);
});

// ---- mutation-testing additions (rle.js) ----
test("rle: booleans encode as bits; non-strings are rejected; undefined length means any length", () => {
  assert.equal(encodeBits([true, false, true]), "0,1,1,1");
  assert.equal(rleError(5 as never, null), "rle: not a string");
  assert.equal(rleError(undefined, null), "rle: not a string");
  assert.throws(() => decodeBits(5 as never), /rle: not a string/);
  assert.equal(rleError("2,3", undefined as never), null);
  assert.equal(rleError("2,3", 5), null);
  assert.equal(rleError("", 0), null);
});

test("rle: very long runs round-trip (no hidden run cap)", () => {
  const n = 1_500_000;
  assert.equal(encodeBits(new Uint8Array(n).fill(1)), `0,${n}`);
  assert.equal(encodeBits(new Uint8Array(n)), `${n}`);
  assert.equal(rleLength(`2,${n}`), n + 2);
  assert.equal(rleCount(`2,${n}`), n);
});
