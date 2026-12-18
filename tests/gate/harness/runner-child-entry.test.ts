// Regression, target-app-1 hub (2026-12-14): the built CLI
// (`node dist/cli.js gate`) spawned `dist/harness/child.ts`, which tsc never
// emits, so every trace-oracle child died with MODULE_NOT_FOUND (`limit
// exit:1`, no records) and every fixture read DIVERGENT. The child entry must
// resolve to whichever of child.ts / child.js is actually present.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEntry } from "../../../src/harness/runner.ts";

test("childEntry picks child.js in a compiled (dist) directory that has no child.ts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hbc2js-child-entry-"));
  try {
    fs.writeFileSync(path.join(dir, "child.js"), "");
    assert.equal(childEntry(dir), path.join(dir, "child.js"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("childEntry keeps child.ts when running from source", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hbc2js-child-entry-"));
  try {
    fs.writeFileSync(path.join(dir, "child.ts"), "");
    fs.writeFileSync(path.join(dir, "child.js"), "");
    assert.equal(childEntry(dir), path.join(dir, "child.ts"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
