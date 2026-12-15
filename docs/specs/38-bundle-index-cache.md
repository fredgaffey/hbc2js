# 38 — Per-bundle index cache (decode-cache-1215)

**Problem.** Agents query one bundle many times. `find-string`, `privacy-report`
and `decompile --fn` each began with a whole-bundle decode pass (string-use
index, function → Metro module map, the scoped analysis's family/env/kind scan)
whose result depends only on the bundle's bytes.

**Choice.** `src/cache/bundle-index.ts` stores those results once per bundle at
`<root>/<sha256(bundle)>/<section>-<hbc2js version>-f<FORMAT>.json`, root
`$HBC2JS_CACHE_DIR`, else `$XDG_CACHE_HOME/hbc2js/index`, else
`~/.cache/hbc2js/index`. Sections: `strings` (every string id's operand and
literal-buffer loading functions, undecodable count, fn → module map in discovery
order, module count) and `scope-scan` (family roots, env-create sites, function
kinds). Each file is a JSON header line (format, version, section, bundle hash,
payload sha256 + length) then the payload. A failed check is a miss: rebuilt
with one stderr line. Writes use a unique temp file plus an atomic rename. The
content has no timestamps. LRU recency is the directory mtime, and the cap is
`HBC2JS_CACHE_MAX_MB` (default 2048). Off: `--no-cache` or
`HBC2JS_NO_CACHE=1`. Bundles under `HBC2JS_CACHE_MIN_BYTES` (1 MB) are never
cached. `hbc2js cache info|clear`.

**Invariant.** Output is byte-identical with, without and while building the
cache (`tests/gate/cache/bundle-index.test.ts`).

**Rejected.** Caching decoded instructions (a binary IR dump). It is far larger
than the derived facts and slower to load than re-decoding the few functions a
query needs. The string table and function headers are not cached either:
`parseHbc` reads them from the bundle (which must be read and hashed anyway) in
about 0.3 s.
