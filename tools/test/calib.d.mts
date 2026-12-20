// Types for tools/test/calib.mjs (used by tests/support/*.ts).
export interface SlowdownSample { t: number; calibMs?: number; "ŝ"?: number; [k: string]: unknown }
export function kernelOnce(): number;
export function calibSample(reps?: number, run?: () => number): number;
export function median(xs: number[]): number | null;
export function percentile(xs: number[], p: number): number | null;
export function slowdownMem(r: Record<string, unknown> | null | undefined): number;
export function slowdown(o: { calibMs: number | null; calibQuiet: number | null; mem?: number; cap?: number }): number;
export function capFromEnv(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): number;
export function stateDirFromEnv(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;
export function hostKey(env?: Record<string, string | undefined>): string;
export function isQuietSample(r: Record<string, unknown> | null | undefined, o?: { target?: number; swapMax?: number }): boolean;
export interface CalibStore { hosts: Record<string, { samples: Array<{ t: number; ms: number; source?: string }>; quietMs: number | null }> }
export function readCalib(stateDir: string): CalibStore;
export function quietOf(store: CalibStore, host?: string): number | null;
export function addCalibSamples(store: CalibStore, host: string, samples: Array<{ t: number; ms: number; source?: string }>): CalibStore;
export function writeCalib(stateDir: string, store: CalibStore): void;
export function lastSample(file: string | undefined, o?: { ttlMs?: number; now?: number }): SlowdownSample | null;
export function readSamples(file: string | undefined): SlowdownSample[];
export function maxSlowdownBetween(samples: SlowdownSample[], start: number, end: number): number | null;
export function currentSlowdown(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): number | null;
export function calibQuietFromEnv(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): number | null;
export const DEFAULT_CAP: number;
export const QUIET_KEEP: number;
