# 34 — A stable machine contract for the REA provider

**Status: SPEC (process v2).** New subsystem: the CLI surface an external
orchestrator (REA, "Reverse Engineer Anything", MIT) calls as a
caller-supplied provider. The REA-side plan is a private working note.

## Problem

REA integrates outside tools by launching a caller-selected executable,
admitting its version, and parsing its output into Evidence. It needs to:
identify a Hermes bundle, list its Metro modules, and decompile one function or
module. Today `--info --json` has no schema tag, digest or warnings;
`--version` prints a bare string; module listing requires a full `--split`;
`decompile --fn N` prints text only; and the syntax check spawns `node --check`
on a temporary file. REA would have to scrape text and declare process and
file-write effects for what is a read-only analysis.

## Choice

Add a small, versioned JSON contract (`hbc2js-machine/1`) to existing commands,
plus one new read-only `modules` command. Every JSON reply is one object on
stdout, carrying `schema`, the producer version, the input digest and
`warnings[]`. The contract is additive: text output and other `--json` shapes
stay as they are. REA calls only the commands below. It never calls `equiv`
(runs a Hermes VM), `deps --confirm` (network) or `--split`/`export`/`init`
(writes trees).

**Rejected: drive REA through `hbc2js mcp-server`.** It needs a project
directory (spec 17), which is a persistent writable store with an annotation
model. REA's providers are one-shot static reads with their own Evidence and
session model. Bridging two session models would double the lifecycle surface
REA reviews, and the MCP tools are designed for the readability loop, not for
format inspection.

## Contract (`schema: "hbc2js-machine/1"`)

| Call | Reply `kind` | Notes |
|---|---|---|
| `hbc2js --version --json` | `version` | `{hbc2js, contract: 1, hbcVersions: number[], node, calls: string[]}`; `calls` lists the reply kinds the build answers (absent in 0.1.3 and earlier: `info`, `modules`, `function` only), and a provider must check it before `find-string`, because an older build reads an unknown command name as the input path and the next argument as the output path; `hbcVersions` is the sorted list of bytecode versions the opcode-table registry (`src/tables/registry.ts`) accepts, derived from it, never hand-written (the supported set has gaps). REA admits `contract === 1`. |
| `hbc2js --info <in.hbc> --json` | `info` | Today's fields (version, layoutClass, opcodeTable, probe, functionCount, stringCount, sections) plus `input: {sha256, bytes}` and `warnings` (e.g. `W_LAYOUT_ASSUMED` with its override text). |
| `hbc2js modules <in.hbc> --json [--offset N] [--limit N]` | `modules` | **New.** Metro `__d` registrations found by scanning the global function's bytecode only (no decompile): `{total, offset, rows:[{id, factoryFn, deps:[id], fnCount}], next}`, sorted by `id`. Default limit 500. `metro: false, rows: []` for a non-Metro bundle. That is a fact, not an error. |
| `hbc2js decompile <in.hbc> --fn N --json [--passes=none]` | `function` | `{fn, name, moduleId, factoryOf, source, verified: {structurer, syntax}, passes}`. `--module M` resolves to M's factory fn and sets `factoryOf: M`. |
| `hbc2js find-string <in.hbc> <regex> --json --no-cache [-i] [--limit N]` | `strings` | String-table entries matching a JavaScript regex, with the functions and Metro modules that use each: `{pattern, note, cache, total, undecodable, hiddenHuge:[{sid, length, fns}], rows:[{sid, string, length, offset, preview, truncated, fns, modules, use, uses, tag, next?}]}`. Default limit 500. Strings over 4096 chars go to `hiddenHuge` unless `--all`. Decode-only. Without `--no-cache` it writes an index under the cache directory, so a provider that promises no writes passes `--no-cache`. |

Common rules:
- **Errors.** In JSON mode, the reply is `{schema, kind:"error", ok:false, error:{code, message, context}}` on stdout. Exit codes follow spec 00 §6.3: 0 ok, 1 internal, 2 usage, 3 decode, 4 unsupported/ambiguous version or layout, 5 verification failure. Exit 5 still returns `source`, with `verified.syntax:false`.
- **No side effects.** The calls read only the input file (`find-string` with `--no-cache`). They write nothing outside stdout/stderr and spawn no children. In JSON mode the syntax check compiles with `vm.Script` (compile only, never run) instead of `node --check` on a temp file. No network.
- **Size and time.** hbc2js sets no wall-clock limit of its own. REA owns the deadline and kills the process; a kill leaves no state behind. Memory: honour `NODE_OPTIONS=--max-old-space-size=<MB>`. When the heap estimate exceeds the limit, fail fast with `E_RESOURCE` (exit 3) and `context.requiredMb`, never an OOM crash. The check runs right after the input is read, before the parse and the module scan (linux-fix-1221), and compares against the old-space limit (`--max-old-space-size`, `oldSpaceLimitBytes`), not V8's `heap_size_limit`, which adds a young generation sized per platform and Node version (224 MB under `--max-old-space-size=32` on Node 24/Linux, 128 MB on Node 26/macOS): against it a 132 MB estimate passed and the run died by OOM abort on Linux. `source` is never truncated: REA pages or caps its own projection.
- **Stability.** Within `contract: 1`, fields are only added, never renamed or removed. A breaking change bumps `contract` and the schema tag.

**Optional evidence (spec 35).** The four calls accept `--evidence`. Only then does the reply gain an `evidence` object (`labels` mapping fields to `observed`, `derived` or `inferred`; `unknowns`; `limitations`; `provenance` with `producer`, `version`, `input.sha256` and `passes`). Without the flag the output is byte-identical to before; every existing field is unchanged when it is set. On a build that predates it, `--evidence` exits 2 (`E_USAGE`), which is the capability probe. Pinned by `tests/cli/machine-evidence.test.ts` and the golden under `tests/fixtures/agent/machine-no-evidence/`.

**Offline.** No machine call can reach the network. Network-capable features
(npm registry lookups behind `deps --confirm`/guessing, the OSV security gate,
the Anthropic readability backend) live behind other commands;
`tests/gate/release/machine-offline.test.ts` walks the import graph from
`src/machine.ts` and fails if any reachable module could open a connection
(raised on morluto/rea#7038). Test 6b runs every call with connections, DNS and
`fetch` refused, and with an AI backend and API key set in the environment.

## Acceptance tests (`tests/cli/machine-contract.test.ts`)

1. `--version --json` parses, and `contract === 1` and `hbc2js === VERSION`.
2. `--info --json` on a construct fixture has `schema`, `input.sha256`, which matches `sha256(file)`, and `warnings: []`. An ambiguous-v98 fixture carries `W_LAYOUT_ASSUMED`.
3. `modules --json` on the RN template bundle matches `modules.json` ids/deps from `--split` (paging: `offset+limit` covers `total` exactly once). On a non-Metro construct fixture it returns `metro:false`.
4. `decompile --fn N --json` has `source` byte-equal to text-mode `decompile --fn N`. `--module M` equals `--fn <factoryFn of M>`.
5. Error envelope plus exit code for: missing file (2), truncated file (3), a bad `--fn` (2/`E_BAD_FUNCTION_ID`), and an unsupported version (4).
6. No side effects: run every call under an empty temporary `HOME`/`TMPDIR` with a spawn spy. No files are created, and `child_process` is not called.
