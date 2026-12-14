// Stubbed-empty sweep M2: when `unzip` is present but fails on the APK
// (corrupt/truncated archive, listing over maxBuffer), `listZipEntries`
// returned `[]`, so the deps report showed "no native libs, no assets" as
// fact with no note, and bundle extraction said "no bundle found".
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeApk, extractBundleFromApk, extractHermesBundlesFromApk } from "../../../src/deps/apk.ts";

function hasUnzip(): boolean {
  try {
    execFileSync("which", ["unzip"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "hbc2js-apk-unzip-fail-"));
const bad = join(dir, "truncated.apk");
// A local-file-header magic followed by garbage: not a readable zip.
writeFileSync(bad, Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(64, 0x41)]));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("analyzeApk on an APK unzip cannot list carries a note instead of silent empty evidence", { skip: !hasUnzip() && "unzip not on PATH" }, () => {
  const ev = analyzeApk(bad);
  assert.deepEqual(ev.nativeLibs, []);
  assert.ok(
    ev.notes.some((n) => /could not list/.test(n)),
    `expected an unzip-failure note, got ${JSON.stringify(ev.notes)}`,
  );
});

test("bundle extraction reports the unzip failure, not 'no bundle found'", { skip: !hasUnzip() && "unzip not on PATH" }, () => {
  assert.throws(() => extractBundleFromApk(bad), /could not list/);
  assert.throws(() => extractHermesBundlesFromApk(bad), /could not list/);
});
