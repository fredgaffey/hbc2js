// Export render checkpoint (export-perf-1215): each module's readable-render
// outcome is written to disk the moment it is rendered, so an export that is
// interrupted (killed, out of memory, laptop lid) keeps the work it did, and a
// rerun on the same input renders only the modules still missing.
//
// Layout: `<dir>/<key>/<moduleId>.json`, one file per module, each written to
// a temporary name and renamed into place (a file that exists is complete).
// `key` hashes everything an outcome depends on -- the bundle bytes, the
// requested tier, the module name the render header prints, the hbc2js
// version and this format -- so a different input never reuses an outcome;
// opening a checkpoint deletes every other key's directory under `dir`. The
// caller removes `dir` once the export tree is written.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../version.ts";
import type { ReadableOutcome } from "./tiers.ts";

const FORMAT = 1;

/** The checkpoint key for one export input. */
export function renderCheckpointKey(bytes: Uint8Array, tier: string, moduleName: string): string {
  const h = createHash("sha256");
  h.update(`hbc2js-render-checkpoint/${FORMAT}/${VERSION}/${tier}/${moduleName}\0`);
  h.update(bytes);
  return h.digest("hex").slice(0, 32);
}

/** The sibling directory an export into `outDir` checkpoints to. */
export function checkpointDirFor(outDir: string): string {
  return `${outDir.replace(/[\\/]+$/, "")}.hbc2js-render`;
}

export interface RenderCheckpoint {
  /** Outcomes already on disk for this key, by module id. */
  readonly loaded: ReadonlyMap<number, ReadableOutcome>;
  /** Writes one module's outcome (atomically). */
  save(moduleId: number, outcome: ReadableOutcome): void;
}

function isOutcome(x: unknown): x is ReadableOutcome {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  if (o["ok"] === true) return typeof o["code"] === "string" && (o["tier"] === "passes" || o["tier"] === "jsx") && Array.isArray(o["helpersUsed"]) && (o["helpersUsed"] as unknown[]).every((h) => typeof h === "string");
  return o["ok"] === false && typeof o["reason"] === "string";
}

export function openRenderCheckpoint(dir: string, key: string): RenderCheckpoint {
  const own = join(dir, key);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) if (name !== key) rmSync(join(dir, name), { recursive: true, force: true });
  }
  mkdirSync(own, { recursive: true });
  const loaded = new Map<number, ReadableOutcome>();
  for (const name of readdirSync(own)) {
    const m = /^(-?\d+)\.json$/.exec(name);
    if (m === null) continue;
    try {
      const rec = JSON.parse(readFileSync(join(own, name), "utf8")) as { key?: unknown; moduleId?: unknown; outcome?: unknown };
      if (rec.key === key && rec.moduleId === Number(m[1]) && isOutcome(rec.outcome)) loaded.set(rec.moduleId, rec.outcome);
    } catch {
      // Unreadable or foreign: render that module again.
    }
  }
  return {
    loaded,
    save(moduleId: number, outcome: ReadableOutcome): void {
      const file = join(own, `${moduleId}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ key, moduleId, outcome }));
      renameSync(tmp, file);
    },
  };
}
