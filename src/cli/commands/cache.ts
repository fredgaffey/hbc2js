// `hbc2js cache info|clear [--json]`: the per-bundle index cache
// (src/cache/bundle-index.ts, docs/specs/38-bundle-index-cache.md).
import { cacheDisabled, cacheMaxBytes, cacheRoot, clearCache, listEntries } from "../../cache/bundle-index.ts";
import { COMMAND_HELP } from "../usage.ts";

export function runCacheCmd(argv: readonly string[]): number {
  const verb = argv[0];
  const json = argv.includes("--json");
  if (verb === "clear") {
    const n = clearCache();
    process.stdout.write(json ? `${JSON.stringify({ cleared: n, root: cacheRoot() })}\n` : `hbc2js cache: removed ${n} bundle index(es) from ${cacheRoot()}\n`);
    return 0;
  }
  if (verb === "info") {
    const entries = listEntries();
    const total = entries.reduce((a, e) => a + e.bytes, 0);
    if (json) {
      process.stdout.write(`${JSON.stringify({ root: cacheRoot(), disabled: cacheDisabled(), capBytes: cacheMaxBytes(), totalBytes: total, entries: entries.map((e) => ({ bundleSha256: e.key, bytes: e.bytes, files: e.files, lastUsed: new Date(e.lastUsedMs).toISOString() })) })}\n`);
      return 0;
    }
    const mb = (n: number): string => (n / 1048576).toFixed(1);
    process.stdout.write(`root: ${cacheRoot()}${cacheDisabled() ? "  (disabled: HBC2JS_NO_CACHE)" : ""}\nbundles: ${entries.length}, ${mb(total)} MB of ${mb(cacheMaxBytes())} MB cap (HBC2JS_CACHE_MAX_MB; least recently used evicted first)\n`);
    for (const e of [...entries].sort((a, b) => b.lastUsedMs - a.lastUsedMs)) process.stdout.write(`  ${e.key.slice(0, 16)}  ${mb(e.bytes).padStart(8)} MB  last used ${new Date(e.lastUsedMs).toISOString()}  ${e.files.join(" ")}\n`);
    return 0;
  }
  process.stderr.write(`${COMMAND_HELP["cache"]}\n`);
  return verb === undefined || verb === "--help" ? 0 : 2;
}
