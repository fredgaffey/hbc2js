// Types for sha256.js (plain JS shared with the Hermes prelude). Load with loadShared("sha256").
export interface Sha256Api {
  /** UTF-8 encoding; lone surrogates become U+FFFD (as Buffer.from(s, "utf8")). */
  utf8Bytes(s: string): number[];
  /** Digest bytes of a byte array (values 0..255) or of a string as UTF-8. */
  sha256Bytes(input: string | readonly number[]): number[];
  /** Lowercase hex digest of a byte array (values 0..255) or of a string as UTF-8. */
  sha256Hex(input: string | readonly number[]): string;
}
