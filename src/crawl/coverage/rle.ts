// Node-side typed view of the coverage bitmap codec (crawler build plan T08). The codec itself lives in
// src/crawl/shared/rle.js so the Hermes prelude (T20) encodes with the same text; format documented there.
import { loadShared } from "../shared/load.ts";
import type { RleApi } from "../shared/rle.js";

const R = loadShared<RleApi>("rle");

export const encodeBits = (bits: ArrayLike<number | boolean>): string => R.encode(bits);
export const decodeBits = (s: string): number[] => R.decode(s);
export const rleLength = (s: string): number => R.length(s);
export const rleCount = (s: string): number => R.count(s);
export const rleError = (s: unknown, length: number | null): string | null => R.error(s, length);
