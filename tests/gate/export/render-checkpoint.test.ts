// export-perf-1215: export saves each module's render as soon as it is done
// (src/export/render-checkpoint.ts) and a rerun on the same input resumes from
// it, so an interrupted export of a large bundle keeps its work; the render
// phase prints a count line at most every ~10 s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, cleanup } from "./support.ts";
import { repoRoot } from "../../support/paths.ts";
import { checkpointDirFor, openRenderCheckpoint, renderCheckpointKey } from "../../../src/export/render-checkpoint.ts";
import { exportProject } from "../../../src/export/index.ts";

const BUNDLE = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");

test("render checkpoint: the key covers the bytes, the tier and the module name", () => {
  const a = new Uint8Array([1, 2, 3]);
  const k = renderCheckpointKey(a, "passes", "x.hbc");
  assert.equal(renderCheckpointKey(new Uint8Array([1, 2, 3]), "passes", "x.hbc"), k);
  assert.notEqual(renderCheckpointKey(new Uint8Array([1, 2, 4]), "passes", "x.hbc"), k);
  assert.notEqual(renderCheckpointKey(a, "jsx", "x.hbc"), k);
  assert.notEqual(renderCheckpointKey(a, "passes", "y.hbc"), k);
  assert.equal(checkpointDirFor("/a/out/"), "/a/out.hbc2js-render");
});

test("render checkpoint: saved outcomes reload; torn files and other inputs' checkpoints are dropped", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "hbc2js-ckpt-")), "ck");
  try {
    const c1 = openRenderCheckpoint(dir, "k1");
    assert.equal(c1.loaded.size, 0);
    c1.save(7, { ok: true, code: "x", tier: "passes", helpersUsed: ["h"] });
    c1.save(-3, { ok: false, reason: "r" });
    writeFileSync(join(dir, "k1", "9.json"), '{"key":"k1","moduleId":9,"outc');
    writeFileSync(join(dir, "k1", "10.json"), JSON.stringify({ key: "other", moduleId: 10, outcome: { ok: false, reason: "r" } }));
    const again = openRenderCheckpoint(dir, "k1");
    assert.deepEqual([...again.loaded.keys()].sort((a, b) => a - b), [-3, 7]);
    assert.deepEqual(again.loaded.get(7), { ok: true, code: "x", tier: "passes", helpersUsed: ["h"] });
    const other = openRenderCheckpoint(dir, "k2");
    assert.equal(other.loaded.size, 0);
    assert.deepEqual(readdirSync(dir), ["k2"]);
  } finally {
    cleanup(join(dir, ".."));
  }
});

test("export: a rerun resumes from the render checkpoint, pooled or serial, and re-renders only what is missing (rn-template-0.72)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ckpt-export-"));
  const ck = join(dir, "ck");
  try {
    const first = await exportProject(BUNDLE, { workers: 1, checkpointDir: ck });
    const [keyDir] = readdirSync(ck);
    const own = join(ck, keyDir!);
    const saved = readdirSync(own).filter((n) => n.endsWith(".json"));
    assert.ok(saved.length > 400, `expected a checkpoint file per module, got ${saved.length}`);
    // Tamper with one ok outcome (proves it is reused, not re-rendered) and
    // delete another (proves a missing one is rendered again, identically).
    const recs = saved.map((n) => ({ n, rec: JSON.parse(readFileSync(join(own, n), "utf8")) as { outcome: { ok: boolean; code?: string } } }));
    const ok = recs.filter((r) => r.rec.outcome.ok);
    const tampered = ok[0]!;
    tampered.rec.outcome.code = `${tampered.rec.outcome.code}\n// resumed-from-checkpoint\n`;
    writeFileSync(join(own, tampered.n), JSON.stringify(tampered.rec));
    rmSync(join(own, ok[1]!.n));
    for (const workers of [2, 1]) {
      const again = await exportProject(BUNDLE, { workers, checkpointDir: ck });
      const differing = [...first.files.keys()].filter((rel) => rel !== "EXPORT.json" && again.files.get(rel) !== first.files.get(rel));
      assert.equal(differing.length, 1, `workers=${workers}: expected only the tampered module to differ, got ${differing.join(", ")}`);
      assert.match(again.files.get(differing[0]!)!, /resumed-from-checkpoint/);
      assert.deepEqual([...again.files.keys()].sort(), [...first.files.keys()].sort());
      assert.ok(existsSync(join(own, ok[1]!.n)), `workers=${workers}: the re-rendered module was not saved back to the checkpoint`);
      rmSync(join(own, ok[1]!.n));
    }
  } finally {
    cleanup(dir);
  }
});

test("export CLI: render count lines, and the checkpoint is removed once the tree is written (rn-template-0.72)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ckpt-cli-"));
  const out = join(dir, "out");
  try {
    mkdirSync(checkpointDirFor(out) + "/stale-key", { recursive: true });
    const r = spawnSync(process.execPath, [CLI, "export", BUNDLE, "--out", out], { encoding: "utf8", env: { ...process.env, HBC2JS_WORKERS: "2", HBC2JS_PROGRESS_INTERVAL_MS: "0" }, timeout: 600_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /rendering: \d+\/\d+ modules/);
    assert.ok(!existsSync(checkpointDirFor(out)), "checkpoint left behind after a written tree");
  } finally {
    cleanup(dir);
  }
});
