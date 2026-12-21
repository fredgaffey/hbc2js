# 37. privacy-report: one-command privacy / tracking check

**Problem.** "Does this app track me, and where does it send data?" took a
sequence of commands (`find-string`, `deps`, `unzip`, manual grep) or a
whole-bundle decompile (minutes, gigabytes). New users started with the
decompile.

**Choice.** `hbc2js privacy-report <app.apk|bundle> [--json] [--out f] [--all] [--no-deps]`
answers from decode-only evidence:
- one bytecode decode pass (`findStringUses`, shared with `find-string`) for
  URL/host literals, SDK native-module names and identifier API/field names,
  with the functions that load each string **and** the functions that build an
  object/array literal from a buffer holding it (`{dsn: "https://..."}`), and
  their Metro modules;
- `deps` (offline) for module ownership (npm package per Metro module) and the
  React Native version; `--no-deps` skips it;
- the APK's `lib/*/*.so` names and manifest permissions (`analyzeApk`: aapt
  when on PATH, else a heuristic string scan, labelled as such);
- a small curated SDK table (`src/privacy/signatures.ts`: packages, native
  module names, `.so` names, host suffixes) and identifier table.

Each URL is classified `code` / `literal` / `string-only` (no function or
literal buffer references it: a data-only reference) / `link-or-doc`
(documentation hosts, links inside prose). The default text view shows hosts
with code or literal use; the rest are counted (`--all`, `--json` list them).
An identifier name and an endpoint URL in the same function (or an identifier
query parameter such as `?uniqueId=` in the URL) is a high-signal flow. SDK
confidence: high with two independent evidence kinds (or a signature match /
`.so`), medium with one, low for weak evidence (generic names, string-only
hosts, deps hints derived from the same strings). Every report states what was
searched and what was not, and never says "no tracking". "Needs a closer look"
lists `hbc2js decompile <bundle> --fn N` commands for the functions that would
settle intent. Nothing is sent over the network.

**Rejected.** Building the report on an `init` project (`secrets hosts`,
`query`): exact callers and data flow, but a whole-bundle decompile first,
which is the cost this command exists to avoid. The project route stays the
follow-up for call-graph questions.

**Acceptance.** `tests/gate/privacy/privacy-report.test.ts` (synthetic
fixture `tests/fixtures/privacy/app.js`, compiled with `tools/hermesc/v96`:
fetch URLs, a Sentry-like init with a DSN in an object literal, a device-id
read appended to a URL, a doc link; plus a synthetic APK built in the test).
A real 30 MB app must finish in well under 3 minutes.

**Round-4 F10.** Templated hosts (`{region}.api.x.com`) are not endpoints; documentation-link hosts are counted ("N documentation-link host(s) omitted"), not named, in the default view.

**Round-4 F13.** The native/dex gap is a top-level `Caveat:` line before section 1 (`caveats` in --json), not a footer item.

**Round-4 F11.** Each identifier hit prints its owner and a confidence (high/medium near an endpoint URL, low inside an identified library or for a field name); section 3 ends with "Tested, no evidence found (N of M signatures): ..." (`sdksTested` in --json), so zero matches is visible.

**Round-4 F5.** Identifiers are ranked by confidence (an identifier read in the function that builds an endpoint URL first); a function naming 3 or more identifier APIs is a library method table, listed once, and its Metro module is left out of "Needs a closer look".

**Round-4 F8.** An SDK's "closer look" pointer is its init call site: the evidence function (usually the native binding) is resolved to its first caller with the `find-callers` scan, climbing out of the SDK's own Metro module (at most 3 hops); with no caller found it says "binding function".

**Round-4 F9.** `--progress` (or a TTY) prints per-stage lines including the deps stages. Decision: deps stays ON by default (owners feed F4/F5/F11, and `--no-deps` first-pass reports are much less useful), but its result is cached per bundle sha256 in `$HBC2JS_CACHE_DIR/privacy-deps`, so only the first run pays the minutes; `--fresh-deps` redoes it (needed after a signature-DB update).
