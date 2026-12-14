// Types for tools/test/pool.mjs (L3 machine-wide worker-token pool).
export interface PoolConfig { on: boolean; total: number; heavy: number; minShare: number }
export interface Token { kind: "light" | "heavy"; names: string[] }
export type Spec = { kind: "light"; want?: number; min?: number } | { kind: "heavy" };
export interface Holder { name: string; owner: { pid: number; procStart: string | null; label?: string; at?: string } | null; stale: boolean }
export interface WaitStatus { waitedMs: number; held: number; total: number; pids: number[] }
export interface Pool {
  dir: string; total: number; heavy: number;
  tryAcquire(spec: Spec): Token | null;
  acquire(spec: Spec, opts?: { sleep?: (ms: number) => Promise<void>; onWait?: (s: WaitStatus) => void }): Promise<{ token: Token; waitedMs: number }>;
  release(token: Token | null): void;
  holders(): Holder[];
}
export function poolConfig(o: { env?: Record<string, string | undefined>; platform?: string; cores: number }): PoolConfig;
export function poolDir(stateDir: string, env?: Record<string, string | undefined>): string;
export function openPool(o: { dir: string; total: number; heavy: number; label?: string; pid?: number; start?: string | null;
  isAlive?: (pid: number) => boolean; startOf?: (pid: number) => string | null; now?: () => number; pollMs?: number; graceMs?: number; reapLockMs?: number }): Pool;
export function isHeavyFile(path: string): boolean;
