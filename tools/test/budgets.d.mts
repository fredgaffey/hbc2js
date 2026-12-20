// Types for tools/test/budgets.mjs.
export const FLOOR_MS: number;
export const NO_BASELINE_MS: number;
export const KEEP_OBS: number;
export function ceilMsFromEnv(env?: Record<string, string | undefined>): number;
export function budgetsOn(env?: Record<string, string | undefined>): boolean;
export function testKey(file: string, title: string): string;
export function testTimeoutMs(o: { p95u?: number | null; calibQuiet?: number | null; s?: number | null; ceilMs?: number; floorMs?: number }): number;
export function childTimeoutMs(s: number | null | undefined): number;
export function runQualifies(o: { maxS: number | null | undefined; acceptance?: boolean; rerun?: boolean; seeded?: boolean }): boolean;
export interface Baselines { tests: Record<string, { obs: number[]; p95u: number; n: number; lastSeen: string }>; files: Record<string, { obs?: number[]; medianU?: number; rssObs?: number[]; p95RssMB?: number }> }
export function readBaselines(path: string): Baselines;
export function writeBaselines(path: string, b: Baselines): void;
export function baselinesPath(stateDir: string, host: string): string;
export function updateBaselines(b: Baselines, o: { tests?: Array<{ file: string; title: string; durationMs: number | null }>; calibMs: number | null; qualifies: boolean; rss?: Array<{ file: string; peakRssMB: number }>; now?: string }): Baselines;
export interface RssRow { file: string; title: string; ownMaxRssMB: number | null; riseMB: number | null; childMaxRssMB: number; children: number; peakRssMB: number }
export function peakRss(records: Array<Record<string, any>>): RssRow[];
export function readJsonl(p: string): Array<Record<string, any>>;
export function passedTopTests(verdicts: Array<{ outcomes: Array<{ path?: string[]; status?: string; file?: string; durationMs?: number | null }> } | null>, rel?: (f: string) => string): Array<{ file: string; title: string; durationMs: number | null | undefined }>;
