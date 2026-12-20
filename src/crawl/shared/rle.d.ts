// Types for rle.js (plain JS shared with the Hermes prelude). Load with loadShared("rle").
export interface RleApi {
  /** Canonical run-length string of a bitmap (truthy entries are 1). */
  encode(bits: ArrayLike<number | boolean>): string;
  /** Bits of a canonical string; throws `rle: ...` on anything else. */
  decode(s: string): number[];
  /** Number of bits. Throws on a malformed string. */
  length(s: string): number;
  /** Number of 1 bits. Throws on a malformed string. */
  count(s: string): number;
  /** null when `s` is canonical (and has `length` bits, unless length is null), else a message. */
  error(s: unknown, length: number | null): string | null;
}
