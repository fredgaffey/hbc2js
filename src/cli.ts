#!/usr/bin/env node
// docs/specs/00-project-skeleton.md §6.3 — the only place in the codebase allowed to
// touch stdout/stderr or call process.exit.
import { parseDepsArgs, type DepsArgs } from "./deps/cli-args.ts";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import v8 from "node:v8";
import { ErrorCode, Hbc2jsError } from "./errors.ts";
import { parseHbc } from "./parse/module.ts";
import { scanBundleRegistrations } from "./deps/dscan.ts";
import { decodeFunction } from "./disasm/decode.ts";
import type { LayoutClass, OpcodeTableId } from "./parse/types.ts";
import { printModule } from "./disasm/print.ts";
import type { DisasmMode } from "./disasm/print.ts";
import { VERSION } from "./version.ts";
import { MACHINE_SCHEMA, errorReply, infoEvidence, inputDigest, runFindString, runMachineDecompile, runModules, versionEvidence, versionReply, warningsOf } from "./machine.ts";
import { runProgram } from "./harness/runner.ts";
import type { RunOptions } from "./harness/runner.ts";
import { compareTraces, TRACE_VERDICT } from "./harness/compare.ts";
import { hbcVsJsUnderHermes } from "./harness/hbc-equiv.ts";
import { deriveNativeManifest, overrideFor } from "./harness/native-manifest.ts";
import { DEFAULT_FIRST_NATIVE, acquireBootSource, bootTrace, compareBootTraces, equivBootTraceOptions } from "./harness/boot-equiv.ts";
import { normaliseModule, diffNormalised } from "./harness/roundtrip.ts";
import { runTier, hbc2jsDecompiler } from "./harness/tiers.ts";
import type { Tier } from "./harness/tiers.ts";
import { VERDICT } from "./harness/ladder.ts";
import type { OracleName } from "./harness/ladder.ts";
import { decompile, decompileAst, decompileFunction, decompileTree, nodeCheck, prepareModule } from "./decompile.ts";
import { analyseModule } from "./cfg/index.ts";
import { NameService, OverlayStore, bindingKey, regId, shortForm } from "./name-overlay/index.ts";
import type { Confidence, NameRecord, Source } from "./name-overlay/index.ts";
import { describePasses } from "./passes/index.ts";
import { runDeps } from "./deps/index.ts";
import { formatReportText, packageJsonDependencies } from "./deps/report.ts";
import { splitProject } from "./split/index.ts";
import { writeSplitResult } from "./split/write.ts";
import { renderModuleReadable } from "./split/render-module.ts";
import type { ReadableTier } from "./split/render-module.ts";
import type { ModulesIndex } from "./artifact/schema.ts";
import { writeArtifact } from "./artifact/write.ts";
import { buildIndexRows } from "./artifact/index-rows.ts";
import { openProjectDb } from "./projdb/db.ts";
import { initProjectDb } from "./projdb/ix-write.ts";
import { exportProject } from "./projdb/export.ts";
import { rebuildProject } from "./projdb/rebuild.ts";
import { verifyProject } from "./projdb/verify.ts";
import { adoptShard, allShardPaths, classifyThreeWay, diffShard, restoreShard } from "./projdb/threeway.ts";
import { installPreCommitHook } from "./projdb/hooks.ts";
import { ArtifactService } from "./artifact/service.ts";
import { listNameable, contextSites } from "./artifact/frame-queries.ts";
import { rawFrameBodies } from "./name-overlay/frames.ts";
import { analyseModuleParallel } from "./parallel/analysis-pool.ts";
import type { Stmt } from "./emit/ast.ts";
import type { WorkerBackend } from "./workers/backend.ts";
import { bindingHints } from "./readability/binding-hints.ts";
import { backendForId, resolveBackendId, BackendSelectionError } from "./readability/backends.ts";
import { runNamePass, namedCount } from "./readability/name-pass.ts";
import { runAdversarialRecheck } from "./readability/evaluate.ts";
import { runReadabilityAgent, AgentDriverError } from "./readability/agent-driver.ts";
import { gateRewrite, rewriteSidecar } from "./readability/rewrite.ts";
import type { RewriteProposal } from "./readability/types.ts";
import { computeSrcScope } from "./readability/scope.ts";
import type { NamePassTarget } from "./readability/name-pass.ts";
import { readSplitDir, segregateSplitTree, writeSegregateResult } from "./split/segregate.ts";
import { exportProject as exportBundleProject, writeExportResult } from "./export/index.ts";
import type { ExportTier } from "./export/index.ts";
import { checkBundle } from "./tooling/check-bundle.ts";
import { sizeDiff } from "./tooling/sizediff.ts";
import { assertRnDirExists, runSeams } from "./tooling/seams.ts";
import { main as runDeviceMain } from "./device/device.ts";
import type { SubstituteMode } from "./export/substitute.ts";
import type { DepsReport } from "./deps/report.ts";
import { reconstructNativeProject } from "./native/reconstruct.ts";
import { ingestNative, openApk } from "./native/ingest.ts";
import { ProjectService } from "./project/service.ts";
import type { AnnotationRow } from "./project/service.ts";
import type { EvidenceRef, FindingStatus, Provenance, Severity, Tag } from "./project/schema.ts";
import type { ResolvedFinding } from "./project/findings.ts";
import { SecretsService } from "./secrets/service.ts";
import { startUiServer, buildReadabilityCtx } from "./ui-server/server.ts";
import { dbPath as projectDbPath } from "./projdb/artifact-read.ts";
import { McpContext } from "./mcp/context.ts";
import { buildToolTable, serveMcpStdio } from "./mcp/server.ts";
import { HelpTopicError, isHelpTopic, loadHelpTopic } from "./mcp/help.ts";
import { acquireOutLock } from "./util/out-lock.ts";
import type { OutLock } from "./util/out-lock.ts";
import { enableProgress, progress } from "./util/progress.ts";
import { BOOT_HEAP_BYTES_PER_BUNDLE_BYTE, DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, maybeReexecForHeap, scopedHeapBytes } from "./util/heap-reexec.ts";
import { acquireHeavySlot } from "./util/heavy-lock.ts";
import { currentInvocation, envUnresolvedHint, rerunCommand } from "./util/cli-rerun.ts";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { userVmDir } from "./harness/hermes-vm.ts";
import type { Tier as SecretTier } from "./secrets/patterns.ts";

const USAGE = `hbc2js ${VERSION} — Hermes bytecode (HBC) -> JavaScript decompiler

Start here: don't begin with a whole-bundle decompile (10+ min, 8+ GB on a real app). Fast path, seconds each:
  unzip -o app.apk assets/index.android.bundle -d app && B=app/assets/index.android.bundle
  hbc2js info $B                                 version, function/string counts
  hbc2js find-string $B 'https?://|api[.]'       matching strings -> function ids + Metro module ids
  hbc2js decompile $B --fn N                     read just that function (or --module M --json)
Common workflows (task recipes: docs/RECIPES.md; per-command help: hbc2js <command> --help):
  Audit:      hbc2js privacy-report app.apk [--json] [--out report.md]   one command: endpoints, SDKs, identifiers, permissions (fast, no decompile)
              find-string as above; hbc2js deps $B (npm packages, by bytecode signature)
              hbc2js init $B --out proj --progress          (whole-bundle decompile + project db; minutes on a real app)
              hbc2js secrets scan --artifact proj; hbc2js secrets hosts --artifact proj
              hbc2js query string-grep "https://" --artifact proj; hbc2js query who-calls N --artifact proj
              (--artifact is init's --out directory)
  Read code:  hbc2js decompile $B --fn N                    (one function, seconds on any bundle)
              hbc2js decompile $B out.js --progress [--lenient-env]   (whole bundle)
  Modify:     hbc2js export $B --out exp --progress; edit + rebuild; hbc2js equiv --boot $B exp
  Whole-bundle runs size their own heap and queue on one machine-wide slot (--no-lock skips it).

Usage:
  hbc2js <input.hbc> [out.js]      decompile to JavaScript (specs 03-05)
  hbc2js decompile <input.hbc> [out.js|--out <file>] [--fn N] [--lenient-env] [--progress]
                                   decompile (whole bundle, or scoped to fn N); see hbc2js decompile --help
  hbc2js --info <input.hbc>        print header/layout/section info and exit
  hbc2js disasm <input.hbc> [options]   disassemble to text (spec 02)
  hbc2js equiv <a.js> <b.js>       execution-trace equivalence (spec 06)
  hbc2js equiv --hbc <a.hbc> <b.js>     bytecode (Hermes VM) vs decompiled JS
  hbc2js equiv normalise <a.hbc> <b.hbc>  normalised-disassembly diff (D3)
  hbc2js equiv --boot <a> <b> [--first-native N] [--seed N] [--vm <path>]
                                   whole-bundle boot-trace oracle (spec 31)
  hbc2js equiv --boot <original> <export-dir> [--phase register|run] [--horizon-ms N] [--export-exec source|bytecode] [--json] [--progress]
                                   export boot proof (spec 33; prints export-boot/1)
  hbc2js gate [options]            run the gate tier (spec 06 §7)
  hbc2js sweep [options]           run the sweep tier (spec 06 §7)
  hbc2js deps <bundle.hbc|.apk>    identify npm dependencies (D17/D17a/D17b)
  hbc2js name <set|get|revert|search|list|context> …   Design-D naming overlay (docs/RENAME.md)
  hbc2js readability rewrite <input.hbc> --fn N --code <file>   equiv-gated function rewrite (spec 28 section 9.7)
  hbc2js readability review <input.hbc> [--adversarial]         review the suggestion queue; --adversarial re-checks high-value names (spec 28 section 9.7)
  hbc2js render --hbc <in.hbc>     render source with the naming overlay applied
  hbc2js segregate <split-dir>     segregate a flat split tree into src/node_modules form (spec 08)
  hbc2js export <bundle.hbc> --out <dir>   a buildable React Native project tree (spec 29; --tier passes|flat|jsx, --overwrite, --substitute none|safe, default safe, --instrument=modules for per-module boot timing)
  hbc2js check-bundle <combined.js> [--root <dir>] [--json]   resolvability check over a Metro-combined bundle: missing require/dependencyMap targets, duplicate __d ids, un-provided free globals, missing registerAsset files
  hbc2js sizediff <original.hbc> <rebuilt.hbc> [--by module|function] [--json]   per-module/per-function bytecode size deltas, totals, ratio, and a growth-shape histogram
  hbc2js seams <bundle.hbc> --rn <unpacked react-native dir> --platform ios|android [--json]   platform-variant seam report: RN-core modules whose bundled body matches the OTHER platform's published .ios.js/.android.js variant
  hbc2js trace-prop <name> --artifact <dir> [--module N] [--all] [--json]   every write/read of a property name across the artifact's string-uses.jsonl/calls.jsonl rows, ordered along the eager dependency graph writer -> reader -- v1 is an index query, not dataflow
  hbc2js screens --artifact <dir> [--all] [--json]   for a react-navigation app: navigators (by creator-function name) and candidate screen names attributed to a component module, from calls.jsonl/calls-resolved.jsonl/string-uses.jsonl/modules.json alone -- heuristic recovery, not proof
  hbc2js actions --artifact <dir> [--all] [--json]   for a redux/flux-style app: action "type" string constants -> the function that (heuristically) creates each one, its (heuristic) reducers and dispatch sites, from string-uses.jsonl alone -- co-occurrence only, never proof
  hbc2js query <verb> --artifact <dir> …   query the P2.1 decompile artifact (docs/specs/10-artifact-format.md §3)
  hbc2js project <verb> --artifact <dir> …   the P2.2 project store: tags/comments/bookmarks/findings (docs/specs/11-project-store.md §3)
  hbc2js secrets <verb> --artifact <dir> …   the P2.3 string-secrets indexer: scan/report/list/show/hosts/paths (docs/specs/12-string-secrets.md §5)
  hbc2js init <bundle.hbc> [--out <dir>]     create a project.hbcproj (docs/specs/16-project-db.md §4.1): split
                                              render + ix_* index rows in one SQLite file; refuses if it exists
  hbc2js hbcproj export <project.hbcproj>    materialise analysis/ + log/ shards from the DB (names, annotations, findings, readability)
  hbc2js hbcproj rebuild <project.hbcproj>   regenerate a FRESH DB's annotation state from analysis/ + log/ (recovery)
  hbc2js hbcproj verify <project.hbcproj> [--full]   check shard hashes + the log/ chain; --full re-runs round-trip validators
  hbc2js hbcproj status <project.hbcproj>    classify every analysis/ shard clean/lag/hand-edit/conflict against the db
  hbc2js hbcproj diff <project.hbcproj> [shard...]   show the content difference for changed shards
  hbc2js hbcproj adopt <project.hbcproj> (<shard>|--all) [--force]   fold a hand-edited shard into the db, re-locked
  hbc2js hbcproj restore <project.hbcproj> (<shard>|--all)   discard a hand edit / catch up a lagging shard from the db
  hbc2js hbcproj install-hooks <project.hbcproj> [--force]   (re)install the git pre-commit hook (§11); \`init\` does this best-effort already
                                              (docs/specs/18-project-storage-integrity.md §9 step 0)
  hbc2js ui-server <projectDir> [--port N] [--hbc <bundle.hbc>] [--workers off] [--no-prewarm] [--no-auth] [--origin <url>] [--llm-backend <id>]
                                              serve the Stage-3 UI's JSON API (+ static ui/dist/,
                                              docs/specs/22-ui-mvp.md §1/§3) over that project directory, localhost only
                                              (--no-prewarm skips the post-listen whole-bundle frame warm, docs/UI.md "Cold start";
                                              --no-auth disables the spec-26 L2 per-run bearer token, for the e2e rigs; --port
                                              defaults to 0 (kernel-assigned) when omitted; --origin pins CORS to one exact origin;
                                              --llm-backend picks the spec-28 readability routes' backend id (claude-cli|haiku|replay|
                                              heuristic|fake), same set HBC2JS_LLM_BACKEND accepts -- --llm-backend wins when both are given)
  hbc2js readability agent <project> --module M | --fn N | --file <path>
                                              [--hbc <bundle.hbc>] [--llm-backend <id>] [--model <m>] [--max-turns N]
                                              spawn a claude -p agent wired to the mcp-server tool table; nothing is ever promoted
  hbc2js mcp-server <project> [--hbc <bundle.hbc>] [--llm-backend <id>]
                                              serve the spec-17 MCP analysis surface (read/annotate tools) plus, when
                                              <project>/src is a readable tree, the seven spec-28 readability tools, as a
                                              stdio JSON-RPC 2.0 server (initialize/tools/list/tools/call/resources/list/
                                              resources/read)
  hbc2js --help                    print this message
  hbc2js --version [--json]        print the version (--json: hbc2js-machine/1 "version" reply with supported hbcVersions)
  hbc2js modules <in.hbc> [--json] [--offset N] [--limit N]
                                   list Metro __d modules (id, factoryFn, deps, fnCount) from the global function only; no decompile
  hbc2js decompile <in.hbc> (--fn N | --module M) --json [--passes=none]
                                   one function/module as a hbc2js-machine/1 "function" reply (source, verified, warnings); in-process
                                   syntax check, no child processes or files; errors are a JSON envelope (docs/specs/34-rea-provider.md)
  hbc2js help [topic]              start here: agent-facing docs (tldr, tools, workflow,
                                              examples, limits, glossary) -- see docs/TLDR.md
  hbc2js help <command>            same text as "<command> --help" (export, setup-vm, equiv, ...)
  hbc2js help skill                print the agent skill (SKILL.md): when to use hbc2js and the command recipes
  hbc2js setup-vm [84|94|96|98|99|all]   explicit, opt-in fetch of a prebuilt Hermes VM (equiv --boot needs one);
                                              pinned npm pack of the same packages tools/get-hermesc.sh uses; installs to
                                              ~/.cache/hbc2js/hermesc. Never runs implicitly.

Options (decompile):
  --fn N                    scoped readable decompile of ONE function: emit fn N
                            and its nested closures, placed as the whole-module
                            render would, in time proportional to that subtree
                            (not the whole bundle). Also 'hbc2js decompile <hbc>
                            --fn N'. Output is fn N's slice of the full render;
                            names it captures from enclosing scopes appear free
                            (listed in the header comment).
  --function=N              restrict --emit-tree to function index N
  --no-verify               skip the structurer's round-trip isomorphism check
  --emit-tree               print the structurer's tree IR instead of JavaScript
  --emit-ast                print the stage-B JS AST per function instead of JavaScript
  --no-pass <name>          disable one readability pass (repeatable; spec 07)
  --passes=none             run no passes: the M4 baseline output
  --list-passes             list the registered passes and exit
  --no-node-check           skip the built-in 'node --check' of the output
  --no-return-annotations   drop the two default-on return header comments (returns: nothing; async result discarded; H3b)
  --jsx                     opt-in jsx-recover rung (D20): React element calls
                            print as JSX; output is not runnable JS, so the
                            node --check is skipped. With --split, runs the
                            full pass pipeline on every module too.
  --split <outdir>          split into a per-module project tree instead of one
                            file (D17i stage 1 — isolate; docs/DECISIONS.md);
                            also writes a P2.1 artifact (manifest.json +
                            index/*, docs/specs/10-artifact-format.md) into
                            <outdir>
  --overwrite               with --split: allow overwriting an existing
                            artifact directory (default: refuse, §1.3 E4)
  --opcode-table=<id>       force an opcode table instead of probing
  --strict-layout           refuse (E_LAYOUT_AMBIGUOUS) instead of assuming hbc98-late when a v98 opcode table is undecidable
  --force-v98-table         (legacy; now the default, kept for compatibility) resolve E_LAYOUT_AMBIGUOUS by forcing hbc98-late
  --lenient-env             don't refuse the module when an environment access
                            cannot be resolved statically; emit a loud
                            __hbc_unresolved_env(...) marker per site instead
  --stats                   print structurer statistics to stderr
  -o <file>                 write to a file instead of stdout

Memory: decompiling needs roughly 300x the input size in heap (a 10 MB bundle
  ~3 GB, a 50 MB bundle ~15 GB). When that is more than Node's default, hbc2js
  re-runs itself with --max-old-space-size sized from the bundle (capped at 75%
  of RAM) and prints one line with the equivalent command; HBC2JS_HEAP_REEXEC=0
  turns that off. Whole-bundle runs (decompile, init, export, equiv --boot) queue
  on ~/.cache/hbc2js/heavy-<n>.lock (HBC2JS_HEAVY_SLOTS, default 1; --no-lock).

Options (--info):
  --layout=<A|B|C|D|E>             force a layout class instead of probing
  --opcode-table=<id>              force an opcode table instead of probing
  --verify                         exhaustively probe + verify the footer SHA-1
  --json                           emit machine-readable JSON instead of text

Options (disasm):
  --mode=raw|canonical             output format (default: canonical)
  --function=N | --function N      disassemble only function index N (exits
                                    2/E_USAGE if N is missing or not an
                                    integer; exits with E_BAD_FUNCTION_ID if N
                                    is out of range for this bundle)
  --no-cache-indices                omit inline-cache index annotations
  -o <file>                        write to a file instead of stdout

Options (equiv):
  --hbc                     first file is bytecode; run under a matching Hermes VM
  --timeout <ms>            wall-clock budget per program (default 5000)
  --seed <n>                PRNG seed for Math.random and fuzzing (default 0)
  --fuzz[=<n>]              differential function fuzzing, <n> tuples (default 50)
  --relax <list>            fn-names,key-order,error-messages (default fn-names)
  --json                    machine-readable result on stdout
  exit 0 PASS  1 DIVERGENT  2 INCONCLUSIVE  3 harness error

Options (gate, sweep):
  --json                    machine-readable TierReport on stdout
  --only <names>            comma-separated fixture names to restrict to
  --versions <list>         comma-separated HBC versions to restrict to
  --identity                score the identity decompiler (harness self-test)
                            instead of the real one
  --oracles <list>          comma-separated oracle set (default: syntax,trace —
                            or all four with --identity)
  exit 0 all PASS  1 any DIVERGENT/ERROR  2 any INCONCLUSIVE only

Options (deps):
  --out <dir>               decompile-project output dir (project-local DB lives at <dir>/.hbc2js/sigdb)
  --confirm                 run the npm confirm stage (network, implies --online; never executes package code)
  --confirm-jobs N          parallel confirm workers, one scratch RN project each (default min(4, cpus/2); 1 = serial)
  --confirm-cache           also write confirm-built signatures to the user cache (read by later runs)
  --online                  allow the npm registry search (network; off by default)
  --offline                 no network at all, even with --confirm (the default without --online/--confirm)
  --sigdb <dir>             override the project-local signature-DB directory
  --no-shared-db            don't consult tools/pkgsig/db (this repo's starter set)
  --min-instr <n>           minimum-instruction floor before a hash is trusted (default 8)
  --json                    machine-readable DepsReport on stdout
  --exhaustive              score every signature file in every DB layer (pre-QUEUE-22a behaviour);
                             default is evidence-directed: only packages the bundle's own strings
                             give a reason to check (docs/DEPS.md, "evidence-directed matching")

hbc2js segregate <split-dir> [outDir]   (docs/specs/08-segregation.md, milestones 1-3)
  Places a --split tree's modules into node_modules/<pkg>/ (library,
  classify.ts verdict) vs src/ (custom, or named from call/config shape —
  see below) vs _unclassified/ (no verdict, no name signal either).
  src/ modules are named from entry/app-registration/displayName/default-
  export/createSlice/navigator/screen-route signals. Navigator (§3.1) and
  screen (§3.2) detection fire on the create<X>Navigator(...) call shape and
  route-config string literals ALONE — a --deps-report is a CONFIRMING
  signal (raises confidence) but is not required, so screens/navigators are
  still recovered when deps is slow or hasn't been run. outDir defaults to
  "<split-dir>-segregated".
  --deps-report <file>      a 'hbc2js deps --json' report (classification +
                            moduleOwnership); omit to rely on call/config
                            shape alone (lower confidence, no library/src
                            guess for modules with no name signal — those
                            still land in _unclassified/)
  --json                    machine-readable summary on stdout
`;

interface ParsedArgs {
  readonly help: boolean;
  readonly version: boolean;
  readonly info: string | undefined;
  readonly layout: LayoutClass | undefined;
  readonly opcodeTable: OpcodeTableId | undefined;
  readonly verify: boolean;
  readonly json: boolean;
  readonly evidence: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let help = false;
  let version = false;
  let info: string | undefined;
  let layout: LayoutClass | undefined;
  let opcodeTable: OpcodeTableId | undefined;
  let verify = false;
  let json = false;
  let evidence = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--evidence") evidence = true;
    else if (a === "--version" || a === "-v") version = true;
    else if (a === "--info") {
      if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("-")) info = argv[++i];
    }
    else if (a.startsWith("--layout=")) layout = a.slice("--layout=".length) as LayoutClass;
    else if (a.startsWith("--opcode-table=")) opcodeTable = a.slice("--opcode-table=".length) as OpcodeTableId;
    else if (a === "--verify") verify = true;
    else if (a === "--json") json = true;
    else if (info === undefined && !a.startsWith("-")) info = a;
  }
  return { help, version, info, layout, opcodeTable, verify, json, evidence };
}

function fail(code: ErrorCode, message: string, exitCode: number, json: boolean, context: Record<string, unknown> = {}): never {
  if (json) {
    // hbc2js-machine/1 envelope (spec 34); top-level code/message kept for pre-contract readers.
    process.stdout.write(JSON.stringify(errorReply(code, message, context)) + "\n");
  } else {
    // Hbc2jsError.message already carries its "CODE: " prefix; print the code once.
    const bare = message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message;
    process.stderr.write(`hbc2js: ${code}: ${bare}\n`);
  }
  process.exit(exitCode);
}

/** Exit code for a thrown `Hbc2jsError`, per spec 00 §6.3. */
function exitCodeFor(code: ErrorCode): number {
  return code === ErrorCode.E_UNSUPPORTED_VERSION || code === ErrorCode.E_LAYOUT_AMBIGUOUS || code === ErrorCode.E_LAYOUT_NO_CANDIDATE ? 4 : 3;
}

interface DisasmArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly mode: DisasmMode;
  readonly functionIndex: number | undefined;
  readonly showCacheIndices: boolean;
  readonly outPath: string | undefined;
}

function parseDisasmArgs(argv: readonly string[]): DisasmArgs {
  let help = false;
  let input: string | undefined;
  let mode: DisasmMode = "canonical";
  let functionIndex: number | undefined;
  let showCacheIndices = true;
  let outPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "-o") outPath = argv[++i];
    else if (a.startsWith("--mode=")) mode = a.slice("--mode=".length) as DisasmMode;
    else if (a.startsWith("--function=")) functionIndex = Number(a.slice("--function=".length));
    else if (a === "--function") functionIndex = Number(argv[++i]);
    else if (a === "--no-cache-indices") showCacheIndices = false;
    else if (input === undefined && !a.startsWith("-")) input = a;
  }
  return { help, input, mode, functionIndex, showCacheIndices, outPath };
}

/** `hbc2js disasm <input.hbc> [options]` — spec 02 §6.3. */
function runDisasm(argv: readonly string[]): void {
  const args = parseDisasmArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (args.input === undefined) {
    fail(ErrorCode.E_USAGE, "disasm: no input file given (try --help)", 2, false);
  }
  if (args.mode !== "raw" && args.mode !== "canonical") {
    fail(ErrorCode.E_USAGE, `disasm: --mode must be "raw" or "canonical", got ${JSON.stringify(args.mode)}`, 2, false);
  }
  if (args.functionIndex !== undefined && !Number.isInteger(args.functionIndex)) {
    fail(ErrorCode.E_USAGE, `disasm: --function must be an integer`, 2, false);
  }

  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.input);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.input}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }

  let fd: number | undefined;
  try {
    const module = parseHbc(bytes);
    const out: NodeJS.WritableStream =
      args.outPath !== undefined
        ? ((): NodeJS.WritableStream => {
            fd = openSync(args.outPath!, "w");
            const openFd = fd;
            return { write: (chunk: string): boolean => (writeSync(openFd, chunk), true) } as NodeJS.WritableStream;
          })()
        : process.stdout;
    printModule(module, out, {
      mode: args.mode,
      showCacheIndices: args.showCacheIndices,
      moduleName: basename(args.input),
      ...(args.functionIndex !== undefined ? { indices: [args.functionIndex] } : {}),
    });
    if (fd !== undefined) closeSync(fd);
    process.exit(0);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    if (e instanceof Hbc2jsError) fail(e.code, e.message, exitCodeFor(e.code), false);
    fail(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e), 1, false);
  }
}

// ---------------------------------------------------------------------------
// `hbc2js equiv` — docs/specs/06-harness.md §8 (additive; folded into the main
// CLI rather than a separate `hbc2js-equiv` binary per this milestone's task
// boundary).
// ---------------------------------------------------------------------------

interface EquivArgs {
  readonly help: boolean;
  readonly hbc: boolean;
  readonly boot: boolean;
  readonly json: boolean;
  readonly timeout: number;
  readonly seed: number;
  readonly fuzz: number;
  readonly relax: readonly string[];
  readonly firstNative: number;
  readonly vm: string | undefined;
  readonly phase: string;
  readonly horizonMs: number | undefined;
  readonly exportExec: string | undefined;
  readonly progress: boolean;
  readonly positional: string[];
}

function parseEquivArgs(argv: readonly string[]): EquivArgs {
  let help = false;
  let hbc = false;
  let boot = false;
  let json = false;
  let timeout = 5000;
  let seed = 0;
  let fuzz = 0;
  let relax: string[] = ["fn-names"];
  let firstNative = DEFAULT_FIRST_NATIVE;
  let vm: string | undefined;
  let phase = "register";
  let horizonMs: number | undefined;
  let exportExec: string | undefined;
  let progressFlag = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--hbc") hbc = true;
    else if (a === "--boot") boot = true;
    else if (a === "--json") json = true;
    else if (a === "--timeout") timeout = Number(argv[++i]);
    else if (a === "--seed") seed = Number(argv[++i]);
    else if (a === "--fuzz") fuzz = 50;
    else if (a.startsWith("--fuzz=")) fuzz = Number(a.slice("--fuzz=".length));
    else if (a === "--relax") relax = String(argv[++i]).split(",").filter((s) => s.length > 0);
    else if (a === "--first-native") firstNative = Number(argv[++i]);
    else if (a === "--vm") vm = argv[++i];
    else if (a === "--phase") phase = String(argv[++i]);
    else if (a === "--horizon-ms") horizonMs = Number(argv[++i]);
    else if (a === "--export-exec") exportExec = String(argv[++i]);
    else if (a === "--progress") progressFlag = true;
    else positional.push(a);
  }
  return { help, hbc, boot, json, timeout, seed, fuzz, relax, firstNative, vm, phase, horizonMs, exportExec, progress: progressFlag, positional };
}

function equivCode(v: string): number {
  return v === TRACE_VERDICT.EQUIVALENT || v === VERDICT.PASS ? 0 : v === TRACE_VERDICT.DIVERGENT || v === VERDICT.DIVERGENT ? 1 : 2;
}

function runEquivNormalise(a: string, b: string, json: boolean): number {
  let bytesA: Uint8Array;
  let bytesB: Uint8Array;
  try {
    bytesA = readFileSync(a);
    bytesB = readFileSync(b);
  } catch (e) {
    process.stderr.write(`hbc2js equiv normalise: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  try {
    const na = normaliseModule(parseHbc(bytesA));
    const nb = normaliseModule(parseHbc(bytesB));
    const d = diffNormalised(na, nb);
    if (json) {
      process.stdout.write(JSON.stringify(d, null, 2) + "\n");
    } else if (d.equal) {
      process.stdout.write(`EQUIVALENT (normalised disassembly identical, ${na.length} functions)\n`);
    } else if (d.firstDivergence !== null) {
      process.stdout.write(`DIVERGENT (similarity ${(d.similarity * 100).toFixed(1)}%)\n  first difference at function ${d.firstDivergence.fn}:\n    - ${d.firstDivergence.a}\n    + ${d.firstDivergence.b}\n`);
    }
    return d.equal ? 0 : 1;
  } catch (e) {
    process.stderr.write(`hbc2js equiv normalise: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
}

// The comparison itself lives in `src/harness/hbc-equiv.ts` (spec 28 landing
// 2) so the rewrite gate can call the same oracle in-process instead of
// spawning this CLI. This wrapper is presentation only.
function runEquivHermes(a: string, b: string, o: EquivArgs): number {
  const r = hbcVsJsUnderHermes(a, b, { timeoutMs: o.timeout });
  if (o.json) {
    process.stdout.write(
      (r.vm === undefined ? JSON.stringify({ verdict: r.verdict, why: r.why }, null, 2) : JSON.stringify({ verdict: r.verdict, why: r.why, a, b }, null, 2)) + "\n",
    );
  } else process.stdout.write(`${r.verdict} — ${r.why}\n`);
  return equivCode(r.verdict);
}

// docs/specs/31-equiv-boot.md §6, §8: `equiv --boot` — a whole-bundle
// boot-trace oracle. The comparison lives in `src/harness/boot-equiv.ts`;
// this wrapper only acquires each side's source, calls it, and shapes the
// spec §6 JSON object. `ok:true` for EQUIVALENT and DIVERGENT (both
// measured, per the lane's diff(1) exception); `ok:false` only for
// INCONCLUSIVE (HA-01: never reported as EQUIVALENT/PASS).
function runEquivBoot(a: string, b: string, o: EquivArgs): number {
  let srcA: ReturnType<typeof acquireBootSource>;
  let srcB: ReturnType<typeof acquireBootSource>;
  try {
    srcA = acquireBootSource(a);
    srcB = acquireBootSource(b);
  } catch (e) {
    process.stderr.write(`hbc2js equiv --boot: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  const opts = { seed: o.seed, firstNative: o.firstNative, timeoutMs: o.timeout, ...(o.vm !== undefined ? { vm: o.vm } : {}) };
  // Spec 31 §4.2 (L4): side A's native-module manifest, for both sides.
  const natives = deriveNativeManifest(srcA.source, overrideFor(a));
  // Class-syntax lowering resolves Babel from B's directory upward (nearest
  // node_modules), the same Babel for both sides (0.1.2 benchmark b2: an
  // npm-installed hbc2js has no Babel of its own); a webpack original is
  // detected from B's export tree as exportBootProof does.
  const side = equivBootTraceOptions(a, b, { ...opts, natives });
  const ta = bootTrace(srcA.source, side.a);
  const tb = bootTrace(srcB.source, side.b);
  const cmp = compareBootTraces(ta, tb);
  const inconclusive = cmp.verdict === TRACE_VERDICT.INCONCLUSIVE;
  const vmPath = ta.vm?.path ?? tb.vm?.path ?? null;
  const result = {
    schema: "equiv-boot/1",
    tool: "equiv",
    mode: "boot",
    verdict: cmp.verdict,
    ok: !inconclusive,
    a: { sourceKind: srcA.sourceKind, records: ta.trace.records.length, reachedEnd: ta.reachedEnd },
    b: { sourceKind: srcB.sourceKind, records: tb.trace.records.length, reachedEnd: tb.reachedEnd },
    divergence: cmp.cmp?.divergence ?? null,
    context: cmp.cmp?.context ?? null,
    reason: inconclusive ? cmp.why : null,
    reasonSource: inconclusive ? "compareBootTraces" : "not applicable: the verdict is a measurement (EQUIVALENT or DIVERGENT), not a failure to measure",
    vm: vmPath,
    seed: o.seed,
  };
  if (o.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(`${cmp.verdict} — ${cmp.why}\n`);
    if (cmp.cmp !== null && cmp.cmp.divergence !== null && cmp.cmp.context !== null) process.stdout.write(`\n  a = ${a}\n  b = ${b}\n\n${cmp.cmp.context}\n`);
  }
  return equivCode(cmp.verdict);
}

// docs/specs/33-export-boot.md §1/§3: `equiv --boot <original> <export-dir>`.
// A directory holding EXPORT.json switches to the boot projection; the
// comparison lives in `src/harness/export-boot.ts`, this is presentation.
function isExportDir(p: string): boolean {
  try {
    return statSync(p).isDirectory() && existsSync(join(p, "EXPORT.json"));
  } catch {
    return false;
  }
}

async function runEquivExportBoot(a: string, dir: string, o: EquivArgs): Promise<number> {
  if (o.phase !== "register" && o.phase !== "run") {
    process.stderr.write(`hbc2js equiv --boot: --phase must be register or run, not ${o.phase}\n`);
    return 3;
  }
  if (o.exportExec !== undefined && o.exportExec !== "source" && o.exportExec !== "bytecode") {
    process.stderr.write(`hbc2js equiv --boot: --export-exec must be source or bytecode\n`);
    return 3;
  }
  // Phase lines on stderr (minutes on a real app). Off under --json, as for
  // export/deps (src/util/progress.ts), unless --progress asks for them.
  if (!o.json || o.progress) enableProgress("equiv --boot");
  const { exportBootProof } = await import("./harness/export-boot.ts");
  let r: Awaited<ReturnType<typeof exportBootProof>>;
  try {
    r = await exportBootProof(a, dir, {
      phase: o.phase,
      seed: o.seed,
      ...(o.firstNative !== DEFAULT_FIRST_NATIVE ? { firstNative: o.firstNative } : {}),
      ...(o.horizonMs !== undefined ? { horizonMs: o.horizonMs } : {}),
      ...(o.vm !== undefined ? { vm: o.vm } : {}),
      ...(o.exportExec !== undefined ? { exportExec: o.exportExec as "source" | "bytecode" } : {}),
      timeoutMs: Math.max(o.timeout, 60000),
    });
  } catch (e) {
    process.stderr.write(`hbc2js equiv --boot: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
  if (o.json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  else process.stdout.write(`${r.verdict} (${r.phase}, export ${r.exportExec}) — ${r.reason ?? `app keys ${r.appKeys.a.join(", ")}; ${r.factories.a} factories`}\n`);
  return equivCode(r.verdict);
}

async function runEquiv(argv: readonly string[]): Promise<number> {
  const o = parseEquivArgs(argv);
  if (o.help || o.positional.length === 0) {
    process.stdout.write(USAGE);
    return o.help ? 0 : 3;
  }
  if (o.positional[0] === "normalise") {
    const [, a, b] = o.positional;
    if (a === undefined || b === undefined) {
      process.stderr.write("equiv normalise needs two .hbc files\n");
      return 3;
    }
    return runEquivNormalise(a, b, o.json);
  }
  const [a, b] = o.positional;
  if (a === undefined || b === undefined) {
    process.stderr.write(`equiv needs two files\n\n${USAGE}`);
    return 3;
  }
  if (o.boot && isExportDir(b)) return runEquivExportBoot(a, b, o);
  if (o.boot) return runEquivBoot(a, b, o);
  if (o.hbc || a.endsWith(".hbc")) return runEquivHermes(a, b, o);

  const runOpts: RunOptions = { seed: o.seed, timeout: o.timeout, syncTimeout: Math.max(100, o.timeout - 500), fuzz: o.fuzz, relax: o.relax, maxRecords: 20000 };
  const [ta, tb] = await Promise.all([runProgram(a, runOpts), runProgram(b, runOpts)]);
  const cmp = compareTraces(ta, tb);
  if (o.json) {
    process.stdout.write(JSON.stringify({ verdict: cmp.verdict, why: cmp.why, a, b, evidence: cmp.evidence, records: cmp.records, divergence: cmp.divergence }, null, 2) + "\n");
  } else {
    process.stdout.write(`${cmp.verdict} — ${cmp.why}\n`);
    if (cmp.divergence !== null && cmp.context !== null) process.stdout.write(`\n  a = ${a}\n  b = ${b}\n\n${cmp.context}\n`);
  }
  return equivCode(cmp.verdict);
}

// ---------------------------------------------------------------------------
// `hbc2js gate` / `hbc2js sweep` — docs/specs/06-harness.md §7, §9.
// ---------------------------------------------------------------------------

interface TierArgs {
  readonly json: boolean;
  readonly only: string[] | undefined;
  readonly versions: number[] | undefined;
  /** `--identity`: score the harness's identity stand-in, not the decompiler. */
  readonly identity: boolean;
  readonly oracles: OracleName[] | undefined;
}

function parseTierArgs(argv: readonly string[]): TierArgs {
  let json = false;
  let only: string[] | undefined;
  let versions: number[] | undefined;
  let identity = false;
  let oracles: OracleName[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--identity") identity = true;
    else if (a === "--oracles") oracles = String(argv[++i]).split(",").filter((s) => s.length > 0) as OracleName[];
    else if (a === "--only") only = String(argv[++i]).split(",").filter((s) => s.length > 0);
    else if (a === "--versions") versions = String(argv[++i])
        .split(",")
        .filter((s) => s.length > 0)
        .map(Number);
  }
  return { json, only, versions, identity, oracles };
}

async function runTierCmd(tier: Tier, argv: readonly string[]): Promise<number> {
  const o = parseTierArgs(argv);
  // review M4-H1: the gate scored the *identity* decompiler by default, so the
  // command the docs point at contained no execution-equivalence check of the
  // decompiler at all. The real one is the default now; `--identity` keeps the
  // harness self-test reachable.
  const report = await runTier({
    tier,
    ...(o.identity ? {} : { decompiler: hbc2jsDecompiler }),
    ...(o.oracles !== undefined ? { oracles: o.oracles } : {}),
    ...(o.only !== undefined ? { only: o.only } : {}),
    ...(o.versions !== undefined ? { versions: o.versions } : {}),
  });
  if (o.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(`${tier}: ${report.summary.pass} PASS, ${report.summary.divergent} DIVERGENT, ${report.summary.inconclusive} INCONCLUSIVE, ${report.summary.error} ERROR (${report.results.length} checked, ${report.skippedByDesign.length} skipped-by-design)\n`);
    for (const r of report.results) {
      if (r.verdict !== VERDICT.PASS) {
        process.stdout.write(`  ${r.verdict.padEnd(12)} ${r.fixture.name}: ${r.oracles.map((x) => `${x.oracle}=${x.verdict}${x.detail !== undefined ? ` (${x.detail})` : ""}`).join("; ")}\n`);
      }
    }
    const caveatCount = report.results.reduce((n, r) => n + r.caveats.length, 0);
    if (caveatCount > 0) process.stdout.write(`  (${caveatCount} PASS-with-caveat — see docs/DECISIONS.md D14)\n`);
  }
  return report.summary.divergent + report.summary.error > 0 ? 1 : report.summary.inconclusive > 0 ? 2 : 0;
}

interface DecompileArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly outPath: string | undefined;
  readonly functionIndex: number | undefined;
  readonly scopedFn: number | undefined;
  readonly verify: boolean;
  readonly emitTree: boolean;
  readonly emitAst: boolean;
  readonly nodeCheck: boolean;
  readonly split: string | undefined;
  /** `--overwrite`: allow `--split` to write a manifest.json artifact
   *  (docs/specs/10-artifact-format.md §1.3/§10 E4) into a directory that
   *  already holds one. Default: refuse. */
  readonly overwrite: boolean;
  readonly opcodeTable: OpcodeTableId | undefined;
  readonly forceV98: boolean;
  readonly strictLayout: boolean;
  readonly stats: boolean;
  /** `--lenient-env`: markers instead of `E_ENV_UNRESOLVED` (review M4-H2). */
  readonly lenientEnv: boolean;
  /** `--jsx` (D20): opt the `jsx-recover` rung in and print JSX. */
  readonly jsx: boolean;
  /** `--no-return-annotations` (H3b): drop the two default-on return header comments. */
  readonly returnAnnotations: boolean;
  readonly json: boolean;
  /** Spec 35: `--evidence` adds the optional evidence block to the machine (--json) reply. */
  readonly evidence: boolean;
  readonly moduleId: number | undefined;
  readonly withPrelude: boolean;
  readonly grep: string | undefined;
  /** `--progress`: progress lines on stderr even when stderr is not a TTY. */
  readonly progress: boolean;
  readonly passes: { readonly none: boolean; readonly skip: readonly string[]; readonly optIn: readonly string[] };
}

function parseDecompileArgs(argv: readonly string[]): DecompileArgs {
  let help = false;
  let input: string | undefined;
  let outPath: string | undefined;
  let functionIndex: number | undefined;
  let scopedFn: number | undefined;
  let verify = true;
  let emitTree = false;
  let emitAst = false;
  let check = true;
  let split: string | undefined;
  let overwrite = false;
  let opcodeTable: OpcodeTableId | undefined;
  let forceV98 = false;
  let strictLayout = false;
  let stats = false;
  let lenientEnv = false;
  let jsx = false;
  let returnAnnotations = true;
  let passesNone = false;
  let json = false;
  let evidence = false;
  let moduleId: number | undefined;
  let withPrelude = false;
  let grep: string | undefined;
  let progressFlag = false;
  const skipPasses: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "-o" || a === "--out") outPath = argv[++i];
    else if (a.startsWith("--out=")) outPath = a.slice("--out=".length);
    else if (a === "--progress") progressFlag = true;
    else if (a === "--with-prelude") withPrelude = true;
    else if (a === "--body-only") withPrelude = false;
    else if (a === "--grep") grep = argv[++i];
    else if (a.startsWith("--grep=")) grep = a.slice("--grep=".length);
    else if (a === "--passes=none") passesNone = true;
    else if (a === "--json") json = true;
    else if (a === "--evidence") evidence = true;
    else if (a === "--module") moduleId = Number(argv[++i]);
    else if (a.startsWith("--module=")) moduleId = Number(a.slice("--module=".length));
    else if (a === "--no-pass") skipPasses.push(String(argv[++i]));
    else if (a.startsWith("--no-pass=")) skipPasses.push(a.slice("--no-pass=".length));
    else if (a.startsWith("--function=")) functionIndex = Number(a.slice("--function=".length));
    else if (a.startsWith("--fn=")) scopedFn = Number(a.slice("--fn=".length));
    else if (a === "--fn") scopedFn = Number(argv[++i]);
    else if (a === "--no-verify") verify = false;
    else if (a === "--emit-tree") emitTree = true;
    else if (a === "--emit-ast") emitAst = true;
    else if (a === "--no-node-check") check = false;
    else if (a === "--split") split = argv[++i];
    else if (a === "--overwrite") overwrite = true;
    else if (a === "--force-v98-table") forceV98 = true;
    else if (a === "--strict-layout") strictLayout = true;
    else if (a === "--stats") stats = true;
    else if (a === "--lenient-env") lenientEnv = true;
    else if (a === "--jsx") jsx = true;
    else if (a === "--no-return-annotations") returnAnnotations = false;
    else if (a.startsWith("--opcode-table=")) opcodeTable = a.slice("--opcode-table=".length) as OpcodeTableId;
    else if (!a.startsWith("-")) positional.push(a);
  }
  input = positional[0];
  if (outPath === undefined) outPath = positional[1];
  return { help, input, outPath, functionIndex, scopedFn, verify, emitTree, emitAst, nodeCheck: check, split, overwrite, opcodeTable, forceV98, strictLayout, stats, lenientEnv, jsx, returnAnnotations, json, evidence, moduleId, progress: progressFlag, withPrelude, grep, passes: { none: passesNone, skip: skipPasses, optIn: jsx ? ["jsx-recover"] : [] } };
}

function warnIfHeapTooSmall(inputBytes: number, name: string, scoped = false): void {
  const needBytes = scoped ? scopedHeapBytes(inputBytes) : inputBytes * DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE;
  const limitBytes = v8.getHeapStatistics().heap_size_limit;
  if (needBytes <= limitBytes) return;
  const gb = (n: number): string => (n / 1024 ** 3).toFixed(1);
  process.stderr.write(
    `hbc2js: ${name} is ${(inputBytes / 1024 ** 2).toFixed(1)} MB; decompiling it needs roughly ${gb(needBytes)} GB of heap ` +
      `and this Node's limit is ${gb(limitBytes)} GB.\n` +
      `        Re-run as: ${rerunCommand(currentInvocation(), { nodeFlags: [`--max-old-space-size=${Math.ceil(needBytes / 1024 ** 2)}`] })}\n`,
  );
}

/** Progress lines for a whole-bundle run: on when stderr is a TTY or the
 *  command was given --progress, never under --json. */
function wantProgress(flag: boolean, json: boolean): boolean {
  return !json && (flag || process.stderr.isTTY === true);
}

/** `hbc2js <input.hbc> [out.js]` — docs/specs/05-emitter.md §1. */
function runDecompile(argv: readonly string[]): void {
  const args = parseDecompileArgs(argv);
  if (args.help || args.input === undefined) {
    process.stdout.write(USAGE);
    process.exit(args.help ? 0 : 2);
  }
  if (args.moduleId !== undefined && !args.json) {
    // tool-ux-r4 F2: text-mode `--module M` = the scoped render of M's factory.
    let factory: number | undefined;
    try {
      factory = moduleFactoryFn(readFileSync(args.input), args.moduleId);
    } catch (e) {
      fail(ErrorCode.E_IO, `cannot read ${args.input}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
    }
    if (factory === undefined) fail(ErrorCode.E_BAD_FUNCTION_ID, `no module ${String(args.moduleId)} in this bundle (hbc2js modules ${args.input} lists them)`, 2, false);
    process.stderr.write(`hbc2js: module ${String(args.moduleId)} = factory fn#${factory}\n`);
    runDecompile([...argv.filter((a, i) => a !== "--module" && argv[i - 1] !== "--module" && !a.startsWith("--module=")), "--fn", String(factory)]);
    return;
  }
  if (args.json) {
    // Spec 34: the machine path handles --fn N / --module M and reports a
    // missing selector itself.
    process.exitCode = runMachineDecompile(args);
    return;
  }
  if (wantProgress(args.progress, false) && args.scopedFn === undefined) enableProgress("decompile");
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.input);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.input}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  try {
    const opts = {
      moduleName: basename(args.input),
      verify: args.verify,
      resolveV98Ambiguity: args.forceV98,
      strictLayout: args.strictLayout,
      strictEnv: !args.lenientEnv,
      passes: args.passes,
      ...(args.jsx || !args.returnAnnotations ? { emit: { ...(args.jsx ? { jsx: true } : {}), ...(!args.returnAnnotations ? { returnAnnotations: false } : {}) } } : {}),
      ...(args.opcodeTable !== undefined ? { opcodeTable: args.opcodeTable } : {}),
      ...(args.functionIndex !== undefined ? { functionIndex: args.functionIndex } : {}),
    };
    // fn-fast-1214: a scoped --fn run analyses only the function's family,
    // not the bundle, so the whole-bundle heap estimate does not apply.
    warnIfHeapTooSmall(bytes.length, basename(args.input), args.scopedFn !== undefined);
    if (args.split !== undefined) {
      const result = splitProject(bytes, { moduleName: basename(args.input), ...(args.jsx ? { passes: args.passes, jsx: true } : {}) });
      writeSplitResult(result, args.split);
      for (const d of result.diagnostics) process.stderr.write(`hbc2js --split: ${d}\n`);
      const artifact = writeArtifact({
        bytes,
        splitResult: result,
        outDir: args.split,
        passes: args.passes,
        strictEnv: false,
        form: "flat",
        overwrite: args.overwrite,
      });
      process.stdout.write(
        `hbc2js: wrote ${result.modules.length} module file(s) + index.js + MODULES.json to ${args.split}\n` +
          `hbc2js: wrote artifact manifest.json + index/{functions.jsonl,modules.json,ranges.jsonl} ` +
          `(${artifact.functionCount} functions, ${artifact.moduleCount} modules, ${artifact.rangeCount} ranges) to ${args.split}\n`,
      );
      process.exit(0);
    }
    if (args.scopedFn !== undefined && !Number.isInteger(args.scopedFn)) {
      fail(ErrorCode.E_USAGE, `--fn expects an integer function index`, 2, false);
    }
    let text: string;
    if (args.emitTree) {
      text = decompileTree(bytes, opts);
    } else if (args.emitAst) {
      text = decompileAst(bytes, opts);
    } else if (args.scopedFn !== undefined) {
      // Scoped runs are lenient about environments by default (round-2 R9):
      // one unresolvable access must not cost the whole function.
      const target = args.scopedFn;
      const result = decompileFunction(bytes, target, {
        ...opts,
        emit: { ...opts.emit, omitPrelude: !args.withPrelude },
        strictEnv: false,
        analysis: {
          onScope: (s: { readonly family: number; readonly total: number }) =>
            process.stderr.write(`hbc2js: fn#${target}: analysing ${s.family} of ${s.total} functions (its closure family; the rest of the bundle is only scanned)\n`),
        },
      });
      text = result.code;
      const unresolved = result.diagnostics.filter((d) => d.code === "W_ENV_UNRESOLVED").length;
      if (unresolved > 0) {
        process.stderr.write(`hbc2js: fn#${target}: ${unresolved} environment access(es) could not be resolved and are emitted as __hbc_unresolved_env(...) markers (scoped runs are always lenient).\n`);
      }
      if (result.decompileDiagnostics > 0) {
        process.stderr.write(`hbc2js: fn#${args.scopedFn} (or a nested closure) could not be decompiled and was stubbed; see the W_FUNCTION_STUBBED diagnostics.\n`);
      }
    } else {
      const result = decompile(bytes, opts);
      text = result.code;
      const unresolved = result.diagnostics.filter((d) => d.code === "W_ENV_UNRESOLVED").length;
      if (unresolved > 0) {
        process.stderr.write(`hbc2js: --lenient-env: ${unresolved} environment access(es) could not be resolved statically and were emitted as __hbc_unresolved_env(...) markers, which THROW when reached. The output is not faithful at those sites.\n`);
      }
      if (result.decompileDiagnostics > 0) {
        process.stderr.write(`hbc2js: ${result.decompileDiagnostics} of ${result.module.functions.length} functions could not be decompiled (stubbed) — each throws a descriptive Error if reached; see the W_FUNCTION_STUBBED diagnostics.\n`);
      }
    }
    // D20: `--jsx` output is JSX, not runnable JS — the faithfulness guard is
    // jsx-recover's offline inverse check (spec 08 §6), not `node --check`.
    if (!args.emitTree && !args.emitAst && args.nodeCheck && !args.jsx) {
      const check = nodeCheck(text);
      if (!check.ok) {
        process.stderr.write(`hbc2js: emitted JavaScript did not pass 'node --check':\n${check.message}\n`);
        if (args.outPath !== undefined) writeFileSync(args.outPath, text);
        process.exit(5);
      }
    }
    if (args.grep !== undefined && args.scopedFn !== undefined) {
      // tool-ux-r4 F12: only the matching lines, each tagged fn#ID:LINE (the
      // nearest enclosing `// fn#N` marker); exit 1 when nothing matches.
      const re = new RegExp(args.grep);
      let fnId = args.scopedFn;
      const hits: string[] = [];
      text.split("\n").forEach((line, i) => {
        const m = /^\s*\/\/ fn#(\d+)\b/.exec(line);
        if (m !== null) fnId = Number(m[1]);
        else if (re.test(line)) hits.push(`fn#${fnId}:${i + 1}: ${line.trim()}`);
      });
      if (hits.length > 0) process.stdout.write(`${hits.join("\n")}\n`);
      process.exit(hits.length > 0 ? 0 : 1);
    }
    if (args.outPath !== undefined) writeFileSync(args.outPath, text);
    else process.stdout.write(text);
    process.exit(0);
  } catch (e) {
    // `-o`: say so when the error means nothing was written there.
    const noOut = args.outPath !== undefined ? ` (no output was written to ${args.outPath})` : "";
    if (e instanceof Hbc2jsError && e.code === ErrorCode.E_ENV_UNRESOLVED) {
      fail(e.code, envUnresolvedHint(e.message, rerunCommand(currentInvocation(), { addArgs: ["--lenient-env"] })) + noOut, exitCodeFor(e.code), false);
    }
    if (e instanceof Hbc2jsError) fail(e.code, e.message + noOut, exitCodeFor(e.code), false);
    fail(ErrorCode.E_INTERNAL, (e instanceof Error ? e.message : String(e)) + noOut, 1, false);
  }
}

// ---------------------------------------------------------------------------
// `hbc2js init <bundle.hbc>` — docs/specs/16-project-db.md §4.1 fresh path.
// ---------------------------------------------------------------------------

/** `hbc2js init <bundle.hbc> [--out <dir>]`: splits + renders as `--split`
 *  does (§4.1 step 1), then creates `<outDir>/project.hbcproj` (step 2) and
 *  builds the `ix_*` stratum via the same builders `--split`'s artifact uses
 *  (`buildIndexRows`, step 3, "the extractors are reused verbatim, only the
 *  sink changes"), and writes the `init` + `rebuild-index` (gen 1) `log`
 *  rows (step 4). No `index/*.jsonl` is written for this project — §4.1's
 *  "after init, spec-10/11 JSONL files are no longer written by any command
 *  for this project". Refuses (does not `--force`-overwrite) if
 *  `project.hbcproj` already exists (§4.1 step 2, mirrors spec 10 §1.3 E4). */
/** Writes `<outDir>/.gitignore` (§3: "Git-tracked = `src/`, `analysis/`,
 *  `log/`. Gitignored = `cache.db`, `index/`, `scans/`"). This project
 *  stores its operational DB as `project.hbcproj` rather than a `cache.db`
 *  file (spec 16 §4.1's naming, kept as-is here — see the `init` doc
 *  comment above) so it is listed alongside `index/`/`scans/` instead. Only
 *  writes the file if one doesn't already exist, so a re-run (or a repo
 *  that already has its own `.gitignore` conventions) is never clobbered. */
function writeGitignore(outDir: string): void {
  const path = join(outDir, ".gitignore");
  if (existsSync(path)) return;
  writeFileSync(
    path,
    "# docs/specs/18-project-storage-integrity.md §3 — derived/rebuildable state only.\n" +
      "project.hbcproj\n" +
      "index/\n" +
      "scans/\n",
    "utf8",
  );
}

/** `hbc2js ui-server <projectDir> [--port N] [--hbc <bundle.hbc>]` — spec
 *  22 §1/§3: starts the localhost-only JSON server over `src/ui-server/`
 *  and blocks forever (Ctrl-C / SIGTERM to stop), same shape `gate`/`sweep`
 *  give an async subcommand its own exit-code promise. */
async function runUiServer(argv: readonly string[]): Promise<number> {
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write(USAGE);
    return argv.includes("--help") ? 0 : 2;
  }
  const portRaw = flagValue(argv, "--port");
  let port: number | undefined;
  if (portRaw !== undefined) {
    port = Number(portRaw);
    if (!Number.isInteger(port)) {
      process.stderr.write(`hbc2js ui-server: --port must be an integer, got ${portRaw}\n`);
      return 2;
    }
  }
  const hbc = flagValue(argv, "--hbc");
  // spec 23 §2: the server-owned worker pool is ON by default (the shipped
  // backend is offline and deterministic); `--workers off` runs the plain
  // spec-22 server, and the /api/jobs family then answers 503.
  const workersRaw = flagValue(argv, "--workers");
  if (workersRaw !== undefined && workersRaw !== "on" && workersRaw !== "off") {
    process.stderr.write(`hbc2js ui-server: --workers takes on|off, got ${workersRaw}\n`);
    return 2;
  }
  const workers = workersRaw !== "off";
  // docs/UI.md "Cold start": the whole-bundle live-frame analysis is
  // prewarmed right after `listen` by default; `--no-prewarm` skips it
  // (tests use this so a fixture's tiny bundle never warms unasked-for work).
  const prewarm = !argv.includes("--no-prewarm");
  // Spec 26 L2: `--no-auth` is the e2e rigs' mode (never leaves loopback,
  // mints its own throwaway project per run); `--origin` narrows CORS to
  // one exact origin when a caller knows the paired SPA's origin up front.
  const noAuth = argv.includes("--no-auth");
  const origin = flagValue(argv, "--origin");
  // Spec 28 landing 4d: the readability routes' own backend choice, distinct
  // from the spec-23 worker pool's `HBC2JS_LLM_BACKEND` routing (`server.ts`'s
  // `buildUiBackend`) -- `resolveBackendId` still applies the same env
  // fallback when this flag is omitted.
  const llmBackend = flagValue(argv, "--llm-backend");
  try {
    const handle = await startUiServer({
      projectDir,
      workers,
      ...(hbc !== undefined ? { hbc } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(prewarm ? {} : { prewarm: false }),
      ...(noAuth ? { noAuth: true } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(llmBackend !== undefined ? { llmBackend } : {}),
    });
    // Spec 26 L2: "print it in the launch URL" — the SPA lifts `?token=`
    // from `location` into `sessionStorage` on first load (ui/src/api.ts)
    // and sends it back as `Authorization: Bearer` from then on.
    const launchUrl = `http://${handle.host}:${handle.port}/${handle.token !== undefined ? `?token=${handle.token}` : ""}`;
    process.stdout.write(`hbc2js ui-server: listening on ${launchUrl} (project ${projectDir}, workers ${workers ? "on" : "off"})\n`);
    await new Promise<void>(() => {}); // serve forever; Ctrl-C/SIGTERM stops it (no --detach in this MVP, spec 22 §1)
    return 0;
  } catch (e) {
    process.stderr.write(`hbc2js ui-server: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function tryOpenProjectDb(path: string) {
  try {
    return openProjectDb(path);
  } catch {
    return undefined;
  }
}

function runMcpServer(argv: readonly string[]): number {
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write("Usage: hbc2js mcp-server <project> [--hbc <bundle.hbc>] [--llm-backend <id>]\n");
    return argv.includes("--help") ? 0 : 2;
  }
  const hbc = flagValue(argv, "--hbc");
  const llmBackend = flagValue(argv, "--llm-backend");
  const resourcesOpts = hbc !== undefined ? { hbc } : {};
  // Opened (and migrated, `tryOpenProjectDb` -> `openProjectDb` ->
  // `migrateProjectDb`) BEFORE `McpContext` below, same ordering fix and
  // same reason as `startUiServer` (docs/BUGS.md 2026-09-18
  // `ix_module_dep_kind` row): `McpContext`'s `ArtifactService` opens the
  // same file read-only, which cannot migrate it.
  const dbFilePath = projectDbPath(projectDir);
  const db = existsSync(dbFilePath) ? tryOpenProjectDb(dbFilePath) : undefined;
  const mcp = new McpContext(projectDir, resourcesOpts);
  const readabilityCtx = buildReadabilityCtx(db, projectDir, {
    projectDir,
    ...(hbc !== undefined ? { hbc } : {}),
    ...(llmBackend !== undefined ? { llmBackend } : {}),
  });
  const table = buildToolTable(mcp, readabilityCtx?.context);
  serveMcpStdio(table, process.stdin, process.stdout, { exitOnClose: true });
  return 0;
}

function initInput(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out") i++;
    else if (!a.startsWith("-")) return a;
  }
  return undefined;
}

function runInit(argv: readonly string[]): number {
  const input = initInput(argv);
  if (argv.includes("--help") || input === undefined) {
    process.stdout.write(`${COMMAND_HELP.init}\n`);
    if (input === undefined && !argv.includes("--help")) process.stderr.write("hbc2js init: no input bundle given\n");
    return argv.includes("--help") ? 0 : 2;
  }
  // `init` always renders leniently (unresolved environment accesses become
  // __hbc_unresolved_env markers, as --split/export do); --lenient-env is
  // accepted so the decompile spelling works here too.
  if (wantProgress(argv.includes("--progress"), false)) enableProgress("init");
  const outDir = flagValue(argv, "--out") ?? `${input.replace(/\.hbc$/, "")}-project`;
  const dbPath = join(outDir, "project.hbcproj");
  if (existsSync(dbPath)) {
    process.stderr.write(`hbc2js init: ${dbPath} already exists — init refuses to overwrite an existing project.hbcproj (docs/specs/16-project-db.md §4.1); archive or remove it first\n`);
    return 3;
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(input);
  } catch (e) {
    process.stderr.write(`hbc2js init: cannot read ${input}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  try {
    warnIfHeapTooSmall(bytes.length, basename(input));
    progress("splitting the bundle into modules (decompiling every function)");
    const splitResult = splitProject(bytes, { moduleName: basename(input) });
    progress(`split: ${splitResult.modules.length} modules; writing src/ and building the project index`);
    // §3's layout puts decompiled source under `src/`, not the project root
    // (the root also holds `analysis/`, `log/`, `project.hbcproj` — mixing
    // split output in with those would make the pre-commit hook's staged-
    // path filter below ambiguous between "source changed" and "state
    // changed").
    writeSplitResult(splitResult, join(outDir, "src"));
    writeGitignore(outDir);
    const rows = buildIndexRows({ bytes, splitResult, passes: {}, strictEnv: false, form: "flat" });
    const db = openProjectDb(dbPath);
    try {
      initProjectDb(db, rows, { actorWho: "hbc2js-cli" });
    } finally {
      db.close();
    }
    // Best-effort (§9's `init` row: "scaffold the project; install the git
    // pre-commit hook" — a bundle-only run outside any git working tree
    // must not fail just because there is nowhere to put a hook; §11's
    // enforcement only matters once the project is actually committed to).
    const hookResult = installPreCommitHook(outDir, resolve(process.argv[1] ?? "hbc2js"));
    process.stdout.write(
      `hbc2js init: wrote ${splitResult.modules.length} module file(s) to ${join(outDir, "src")} and ${dbPath} ` +
        `(${rows.functionRows.length} functions, ${rows.modulesIndex.modules.length} modules, ${rows.callRows.length} calls)\n` +
        (hookResult.installed
          ? `hbc2js init: installed pre-commit hook at ${hookResult.hookPath} (docs/specs/18-project-storage-integrity.md §11)\n`
          : `hbc2js init: pre-commit hook not installed (${hookResult.reason}) — run \`hbc2js hbcproj install-hooks ${dbPath}\` once this is a git repo\n`),
    );
    return 0;
  } catch (e) {
    if (existsSync(dbPath)) {
      try {
        rmSync(dbPath, { force: true });
      } catch {
        /* best-effort cleanup of a partial project.hbcproj */
      }
    }
    if (e instanceof Hbc2jsError) {
      process.stderr.write(`hbc2js init: FAILED (no ${dbPath} written): ${e.message}\n`);
      return exitCodeFor(e.code);
    }
    process.stderr.write(`hbc2js init: FAILED (no ${dbPath} written): ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// `hbc2js hbcproj export <project.hbcproj>` — docs/specs/18-project-storage-
// integrity.md §9 `export` verb, §R4 implementation-plan step 0.
// ---------------------------------------------------------------------------

/** `hbc2js hbcproj export <project.hbcproj>`: materialises `analysis/` +
 *  `log/` alongside the given `.hbcproj` DB file (§6 step 3, `src/projdb/
 *  export.ts`). `export`/`rebuild`/`verify`/`status`/`diff`/`adopt`/
 *  `restore` are implemented (§R4 steps 0-3, `src/projdb/threeway.ts` for
 *  the last four); `init` (a separate command, `runInit` above) already
 *  covers §9's project-creation verb. */
function runHbcproj(argv: readonly string[]): number {
  const verb = argv[0];
  if (verb === "install-hooks") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj install-hooks <project.hbcproj> [--force]   (re)install the pre-commit hook that blocks committing un-adopted state (docs/specs/18-project-storage-integrity.md §11); " +
          "`init` already does this best-effort — use this to retry once the project is inside a git working tree, or after a hook shape upgrade\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj install-hooks: ${dbFile} does not exist\n`);
      return 2;
    }
    const result = installPreCommitHook(dirname(dbFile), resolve(process.argv[1] ?? "hbc2js"), { force: argv.includes("--force") });
    if (!result.installed) {
      process.stderr.write(`hbc2js hbcproj install-hooks: ${result.reason}\n`);
      return 1;
    }
    process.stdout.write(`hbc2js hbcproj install-hooks: installed ${result.hookPath}\n`);
    return 0;
  }
  if (verb === "export") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj export <project.hbcproj>   materialise analysis/ + log/ shards from the DB (docs/specs/18-project-storage-integrity.md §6 step 0)\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj export: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const result = exportProject(db, dirname(dbFile));
      process.stdout.write(`hbc2js hbcproj export: wrote ${result.written.length} shard(s), ${result.unchanged.length} unchanged (no-op)\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj export: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "rebuild") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj rebuild <project.hbcproj>   regenerate the DB's annotation state from analysis/ + log/ (docs/specs/18-project-storage-integrity.md §6 step 1); " +
          "the target must be a FRESH db (no prior revisions/log rows — append-only, cannot be wiped in place)\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    const projectDir = dirname(dbFile);
    if (!existsSync(projectDir)) {
      process.stderr.write(`hbc2js hbcproj rebuild: ${projectDir} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile); // creates a fresh schema if dbFile doesn't exist yet (the recovery case, §8)
    try {
      const result = rebuildProject(db, projectDir);
      process.stdout.write(
        `hbc2js hbcproj rebuild: restored ${result.activeWritten} active record(s), ${result.revisionsWritten} revisions row(s), ${result.logEntriesWritten} log row(s)` +
          (result.warnings.length > 0 ? `, ${result.warnings.length} warning(s):\n${result.warnings.map((w) => `  - ${w}`).join("\n")}\n` : "\n"),
      );
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj rebuild: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "verify") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj verify <project.hbcproj> [--full]   check shard content-hashes + the log/ hash chain, classifying any divergence as lag or a hand edit (docs/specs/18-project-storage-integrity.md §8/§9); " +
          "--full additionally re-runs the DB<->shards agreement and rebuild round-trip validators (§R3) and re-validates every readability transaction's proof and origins (docs/specs/28-llm-readability.md §9.5)\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj verify: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const result = verifyProject(db, dirname(dbFile), { full: argv.includes("--full") });
      for (const s of result.shards) if (s.status !== "ok") process.stdout.write(`${s.status}: ${s.path}${s.detail !== undefined ? ` — ${s.detail}` : ""}\n`);
      for (const c of result.logChain) if (!c.ok) process.stdout.write(`log-chain-broken: ${c.path}${c.detail !== undefined ? ` — ${c.detail}` : ""}\n`);
      if (result.full !== undefined) {
        for (const d of result.full.detail) process.stdout.write(`full: ${d}\n`);
        process.stdout.write(`full: round-trip=${result.full.roundTrip ? "ok" : "FAIL"} db-shards-agree=${result.full.dbShardsAgree ? "ok" : "FAIL"}\n`);
        process.stdout.write(
          `full: readability-transactions=${result.full.readability.checked} checked, ${result.full.readability.problems.length === 0 ? "proofs + origins ok" : `${result.full.readability.problems.length} PROBLEM(S)`}\n`,
        );
      }
      process.stdout.write(`hbc2js hbcproj verify: ${result.shards.length} shard(s) checked, ${result.logChain.length} log file(s) checked — ${result.ok ? "OK" : "FAILED"}\n`);
      return result.ok ? 0 : 1;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj verify: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "status") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj status <project.hbcproj>   classify every analysis/ shard clean/lag/hand-edit/conflict against the db (docs/specs/18-project-storage-integrity.md §10)\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj status: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const shards = classifyThreeWay(db, dirname(dbFile));
      for (const s of shards) process.stdout.write(`${s.status}: ${s.path}${s.detail !== undefined ? ` — ${s.detail}` : ""}\n`);
      const counts = { clean: 0, lag: 0, "hand-edit": 0, conflict: 0, "corrupt-json": 0 } as Record<string, number>;
      for (const s of shards) counts[s.status] = (counts[s.status] ?? 0) + 1;
      process.stdout.write(`hbc2js hbcproj status: ${shards.length} shard(s) — clean=${counts.clean} lag=${counts.lag} hand-edit=${counts["hand-edit"]} conflict=${counts.conflict} corrupt-json=${counts["corrupt-json"]}\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj status: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "diff") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj diff <project.hbcproj> [shard-path...]   show the content difference between changed shards and what the db would currently produce (docs/specs/18-project-storage-integrity.md §10); defaults to every non-clean shard\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj diff: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const projectDir = dirname(dbFile);
      const requested = argv.slice(1).filter((a) => !a.startsWith("-") && a !== dbFile);
      const targets = requested.length > 0 ? requested : classifyThreeWay(db, projectDir).filter((s) => s.status !== "clean").map((s) => s.path);
      if (targets.length === 0) {
        process.stdout.write("hbc2js hbcproj diff: every shard is clean — nothing to diff\n");
        return 0;
      }
      for (const path of targets) process.stdout.write(diffShard(db, path));
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj diff: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "adopt") {
    const dbFile = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj adopt <project.hbcproj> (<shard-path>|--all) [--force] [--who <name>]   fold a hand-edited shard into the db, exactly like an MCP write, and re-lock it (docs/specs/18-project-storage-integrity.md §10); rejects a shard that fails validation or is a --force-less conflict\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj adopt: ${dbFile} does not exist\n`);
      return 2;
    }
    const rest = argv.slice(1).filter((a) => a !== dbFile);
    const force = rest.includes("--force");
    const whoIdx = rest.indexOf("--who");
    const who = flagValue(rest, "--who") ?? "hbcproj-cli";
    // `whoIdx === -1` (no `--who` given) must not filter out index 0 — the
    // naive `i !== whoIdx + 1` check does exactly that (`-1 + 1 === 0`),
    // silently dropping a lone shard-path argument and turning `hbcproj
    // adopt <db> <shard>` into "no shard given" (found via
    // tests/gate/cli/hbcproj-hooks.test.ts, which — unlike the other adopt
    // tests — calls adopt without `--who`).
    const explicit = rest.filter((a, i) => a !== "--all" && a !== "--force" && (whoIdx === -1 || (i !== whoIdx && i !== whoIdx + 1)));
    const db = openProjectDb(dbFile);
    try {
      const projectDir = dirname(dbFile);
      const targets = rest.includes("--all") ? allShardPaths(projectDir) : explicit;
      if (targets.length === 0) {
        process.stdout.write("hbc2js hbcproj adopt: no shard given — pass a shard path or --all\n");
        return 2;
      }
      let failures = 0;
      for (const path of targets) {
        const result = adoptShard(db, projectDir, path, { source: "human", who }, { force });
        if (result.ok) process.stdout.write(`adopted: ${path} (${result.rids?.length ?? 0} write(s))\n`);
        else {
          failures++;
          process.stdout.write(`rejected: ${path} — ${result.reason}\n`);
        }
      }
      process.stdout.write(`hbc2js hbcproj adopt: ${targets.length - failures}/${targets.length} shard(s) adopted\n`);
      return failures > 0 ? 1 : 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj adopt: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "restore") {
    const dbFile = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj restore <project.hbcproj> (<shard-path>|--all)   discard a hand edit / catch up a lagging shard by re-materialising it from the db (docs/specs/18-project-storage-integrity.md §10)\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj restore: ${dbFile} does not exist\n`);
      return 2;
    }
    const rest = argv.slice(1).filter((a) => a !== dbFile);
    const explicit = rest.filter((a) => a !== "--all");
    const db = openProjectDb(dbFile);
    try {
      const projectDir = dirname(dbFile);
      const targets = rest.includes("--all") ? allShardPaths(projectDir) : explicit;
      if (targets.length === 0) {
        process.stdout.write("hbc2js hbcproj restore: no shard given — pass a shard path or --all\n");
        return 2;
      }
      for (const path of targets) {
        const result = restoreShard(db, projectDir, path);
        process.stdout.write(`restored: ${path}${result.deleted === true ? " (deleted — no live db content for this shard)" : ""}\n`);
      }
      process.stdout.write(`hbc2js hbcproj restore: ${targets.length} shard(s) restored\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj restore: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  process.stderr.write(`hbc2js hbcproj: unknown or unimplemented verb ${verb ?? "(none)"} — only 'export'/'rebuild'/'verify'/'status'/'diff'/'adopt'/'restore'/'install-hooks' are implemented (docs/specs/18-project-storage-integrity.md §R4 steps 0-4)\n`);
  return 2;
}

// ---------------------------------------------------------------------------
// `hbc2js deps` — docs/DECISIONS.md D17/D17a/D17b.
// ---------------------------------------------------------------------------

/** J7's `--known` path: informed confirm, offline by construction (see
 *  `runInformedDeps`'s doc comment). Text mode prints one line per
 *  candidate plus the precision/recall summary; `--json` prints the raw
 *  `InformedPackageResult[]` plus the summary numbers. */
function formatInformedResultsText(results: readonly import("./deps/index.ts").InformedPackageResult[]): string {
  const lines: string[] = [];
  const confirmed = results.filter((r) => r.status === "confirmed");
  const refused = results.filter((r) => r.status === "refused");
  const notFound = results.filter((r) => r.status === "not-found");
  lines.push(`hbc2js deps --known: ${results.length} known packages -- confirmed ${confirmed.length}, refused ${refused.length}, not-found ${notFound.length}`);
  for (const r of results) lines.push(`  ${r.status.padEnd(10)} ${r.package}${r.version !== null ? `@${r.version}` : ""}${r.tier !== null ? ` (${r.tier})` : ""}`);
  return lines.join("\n");
}

async function runInformedDepsCmd(args: DepsArgs): Promise<number> {
  const { loadKnownFile } = await import("./deps/known.ts");
  const { runInformedDeps } = await import("./deps/index.ts");
  const known = loadKnownFile(args.known!);
  const result = runInformedDeps(args.input!, known, {
    ...(args.sigdb !== undefined ? { sigdb: args.sigdb } : {}),
    noSharedDb: args.noSharedDb,
    ...(args.minInstr !== undefined ? { minInstr: args.minInstr } : {}),
  });
  if (args.json) {
    process.stdout.write(JSON.stringify({ results: result.results, report: result.report }, null, 2) + "\n");
  } else {
    process.stdout.write(formatInformedResultsText(result.results) + "\n");
  }
  return 0;
}

async function runPrivacyReportCmd(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const outIdx = argv.indexOf("--out");
  const out = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  const input = argv.find((a, i) => !a.startsWith("-") && !(outIdx >= 0 && i === outIdx + 1));
  if (input === undefined || (outIdx >= 0 && out === undefined)) {
    process.stderr.write(`${COMMAND_HELP["privacy-report"]}\n`);
    return 2;
  }
  try {
    const { runPrivacyReport } = await import("./privacy/run.ts");
    const { formatPrivacyReport } = await import("./privacy/format.ts");
    const t0 = Date.now();
    const report = await runPrivacyReport(input, { deps: !argv.includes("--no-deps"), onProgress: (m) => (process.stderr.isTTY || argv.includes("--progress") ? process.stderr.write(`hbc2js privacy-report: ${m}\n`) : undefined) });
    const text = json ? `${JSON.stringify(report, null, 2)}\n` : formatPrivacyReport(report, { all: argv.includes("--all") });
    if (out !== undefined) {
      writeFileSync(out, text);
      process.stderr.write(`hbc2js privacy-report: wrote ${out} (${((Date.now() - t0) / 1000).toFixed(1)} s)\n`);
    } else process.stdout.write(text);
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js privacy-report: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  }
}

async function runDepsCmd(argv: readonly string[]): Promise<number> {
  const args = parseDepsArgs(argv);
  if (!args.json) enableProgress("deps");
  if (args.help || args.input === undefined) {
    process.stdout.write(USAGE);
    return args.help ? 0 : 2;
  }
  if (args.known !== undefined) {
    try {
      return await runInformedDepsCmd(args);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
      else process.stderr.write(`hbc2js deps --known: ${message}\n`);
      return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
    }
  }
  try {
    const result = await runDeps(args.input, {
      ...(args.out !== undefined ? { out: args.out } : {}),
      confirm: args.confirm,
      confirmCache: args.confirmCache,
      ...(args.confirmJobs !== undefined ? { confirmJobs: args.confirmJobs } : {}),
      offline: args.offline,
      ...(args.sigdb !== undefined ? { sigdb: args.sigdb } : {}),
      noSharedDb: args.noSharedDb,
      exhaustive: args.exhaustive,
      ...(args.minInstr !== undefined ? { minInstr: args.minInstr } : {}),
      // `--confirm` can take several minutes with no other output (a real
      // scratch `npm install`, then one npm-pack + Metro bundle + hermesc
      // compile per candidate) — always to stderr, so it never mixes into
      // `--json`'s stdout.
      ...(args.confirm ? { onProgress: (message: string) => process.stderr.write(`hbc2js deps --confirm: ${message}\n`) } : {}),
    });
    if (process.env.HBC2JS_VERBOSE === "1") for (const h of result.hints) process.stderr.write(`hbc2js deps: hint: ${h}\n`);
    if (args.out !== undefined) {
      const deps = packageJsonDependencies(result.report);
      if (Object.keys(deps).length > 0) {
        mkdirSync(args.out, { recursive: true });
        const pkgJsonPath = join(args.out, "package.json");
        let existing: Record<string, unknown> = { name: "decompiled-app", version: "0.0.0", private: true };
        try {
          existing = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
        } catch {
          // no existing package.json — write a fresh one.
        }
        writeFileSync(pkgJsonPath, JSON.stringify({ ...existing, dependencies: deps }, null, 2) + "\n");
      }
      // spec 27 §L9 (closing the L8 gap): when the input is an `.apk`,
      // ingest its native side into `<out>/native/*.jsonl` first — the same
      // `ingestNative`/`buildNativeTables` API `check-native` verifies, not
      // a re-derivation — so a single `deps <app.apk> --out <dir>` run
      // yields both the JS-side `package.json` above and the native tables
      // the L8 reconstruction hook below reads. Never fails the run: a
      // native-ingestion problem is reported to stderr, exactly like the
      // `nativeChannelForApk` swallow-on-failure convention in
      // `src/deps/index.ts` ("native is optional-by-construction", §1.4).
      // Non-APK input is unchanged: no `native/` directory is written.
      // Re-running is idempotent: `ingestNative` rewrites the same tables
      // from the same bytes each time (spec 27 §4.1 "pure function of
      // input bytes").
      if (extname(args.input).toLowerCase() === ".apk") {
        try {
          const ingested = ingestNative(openApk(args.input), args.out);
          // Always one positive line on success, not just on failure — a
          // silent success looks identical to a build that never wired L9 in
          // the first place (docs/BUGS.md "deps --out native-ingest path
          // (stale dist)" row). `ingested.files` is the exact set of
          // `native/*.jsonl` files just written; `seams` is `null` only when
          // this directory has no JS artifact (yet) to join against.
          const seamsNote = ingested.seams === null ? "no JS artifact yet, seams pending" : `${ingested.seams.length} seams`;
          process.stderr.write(`hbc2js deps --out: native ingestion — ${ingested.tables.reactModules.length} modules, ${ingested.files.size} tables written, ${seamsNote}\n`);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          process.stderr.write(`hbc2js deps --out: native ingestion skipped — ${message}\n`);
        }
      }
      // spec 27 §L8: the native-side reconstruction hook — a silent no-op
      // when `args.out` holds no `native/*.jsonl` tables (never fails the
      // JS-side `deps --out` run over it), a one-line note to stderr when it
      // does run (mirrors `--confirm`'s onProgress convention above).
      const nativeSummary = reconstructNativeProject(args.out);
      if (nativeSummary.ran) {
        process.stderr.write(`hbc2js deps --out: native reconstruction — ${nativeSummary.note}\n`);
      }
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(result.report, null, 2) + "\n");
    } else {
      process.stdout.write(formatReportText(result.report) + "\n");
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js deps: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  }
}

interface CheckBundleArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly root: string | undefined;
  readonly json: boolean;
}

function parseCheckBundleArgs(argv: readonly string[]): CheckBundleArgs {
  let help = false;
  let input: string | undefined;
  let root: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--root") root = argv[++i];
    else if (a === "--json") json = true;
    else if (input === undefined && !a.startsWith("-")) input = a;
  }
  return { help, input, root, json };
}

async function runCheckBundleCmd(argv: readonly string[]): Promise<number> {
  const args = parseCheckBundleArgs(argv);
  if (args.help || args.input === undefined) {
    process.stdout.write(USAGE);
    return args.help ? 0 : 2;
  }
  let text: string;
  try {
    text = readFileSync(args.input, "utf8");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js check-bundle: cannot read ${args.input}: ${message}\n`);
    return 2;
  }
  const root = args.root ?? dirname(resolve(args.input));
  const result = await checkBundle(text, { root, fileExists: existsSync });
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(`hbc2js check-bundle ${args.input}\n`);
    process.stdout.write(`  ok:               ${result.ok}\n`);
    process.stdout.write(`  modules:          ${result.modules}\n`);
    process.stdout.write(`  missingRequires:  ${result.missingRequires.length}\n`);
    for (const r of result.missingRequires) process.stdout.write(`    ${r.from} -> ${r.to} (not registered)\n`);
    process.stdout.write(`  duplicateIds:     ${result.duplicateIds.join(", ") || "(none)"}\n`);
    process.stdout.write(`  freeGlobals:      ${result.freeGlobals.length}\n`);
    for (const g of result.freeGlobals) process.stdout.write(`    ${g.name} (modules: ${g.modules.join(", ")})\n`);
    process.stdout.write(`  missingAssets:    ${result.missingAssets.length}\n`);
    for (const a of result.missingAssets) process.stdout.write(`    module ${a.module}: ${a.resolvedPath}\n`);
  }
  return 0;
}

interface SizeDiffArgs {
  readonly help: boolean;
  readonly original: string | undefined;
  readonly rebuilt: string | undefined;
  readonly by: "module" | "function";
  readonly json: boolean;
}

function parseSizeDiffArgs(argv: readonly string[]): SizeDiffArgs {
  let help = false;
  let original: string | undefined;
  let rebuilt: string | undefined;
  let by: "module" | "function" = "module";
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--by") {
      const v = argv[++i];
      if (v === "module" || v === "function") by = v;
    } else if (a === "--json") json = true;
    else if (!a.startsWith("-")) {
      if (original === undefined) original = a;
      else if (rebuilt === undefined) rebuilt = a;
    }
  }
  return { help, original, rebuilt, by, json };
}

async function runSizeDiffCmd(argv: readonly string[]): Promise<number> {
  const args = parseSizeDiffArgs(argv);
  if (args.help || args.original === undefined || args.rebuilt === undefined) {
    process.stdout.write(USAGE);
    return args.help ? 0 : 2;
  }
  let originalBytes: Uint8Array;
  let rebuiltBytes: Uint8Array;
  try {
    originalBytes = new Uint8Array(readFileSync(args.original));
    rebuiltBytes = new Uint8Array(readFileSync(args.rebuilt));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js sizediff: cannot read input: ${message}\n`);
    return 2;
  }
  let result: Awaited<ReturnType<typeof sizeDiff>>;
  try {
    result = await sizeDiff(originalBytes, rebuiltBytes);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js sizediff: could not measure: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js sizediff ${args.original} ${args.rebuilt}\n`);
  process.stdout.write(`  totals:      original=${result.totals.original} rebuilt=${result.totals.rebuilt} delta=${result.totals.delta}\n`);
  process.stdout.write(`  ratio:       ${result.ratio.toFixed(4)}\n`);
  process.stdout.write(`  unmatched:   originalOnly=${result.unmatched.originalOnly} rebuiltOnly=${result.unmatched.rebuiltOnly}\n`);
  process.stdout.write(
    `  unmatchedModules: originalOnly=${result.unmatchedModules.originalOnly} rebuiltOnly=${result.unmatchedModules.rebuiltOnly} ambiguous=${result.unmatchedModules.ambiguous}\n`,
  );
  process.stdout.write(`  histogram:   reflect-apply=${result.histogram["reflect-apply"]} labelled-break=${result.histogram["labelled-break"]} state-machine-switch=${result.histogram["state-machine-switch"]} other=${result.histogram.other} (of ${result.functionCount} functions)\n`);
  if (args.by === "module") {
    process.stdout.write(`  byModule (${result.byModule.length}):\n`);
    for (const m of result.byModule) {
      const orig = m.originalModule === null ? "-" : String(m.originalModule);
      const reb = m.rebuiltModule === null ? "-" : String(m.rebuiltModule);
      process.stdout.write(
        `    module original=${orig} rebuilt=${reb} [${m.status}]: original=${m.originalSize} (${m.originalFunctions} fns) rebuilt=${m.rebuiltSize} (${m.rebuiltFunctions} fns) delta=${m.delta}\n`,
      );
    }
  } else {
    process.stdout.write(`  byFunction (${result.byFunction.length}):\n`);
    for (const f of result.byFunction) {
      const o = f.original === null ? "-" : `fn${f.original.fn}:${f.original.size}`;
      const r = f.rebuilt === null ? "-" : `fn${f.rebuilt.fn}:${f.rebuilt.size}`;
      const origMod = f.originalModule === null ? "(none)" : f.originalModule;
      const rebMod = f.rebuiltModule === null ? "(none)" : f.rebuiltModule;
      process.stdout.write(
        `    module original=${origMod} rebuilt=${rebMod} ord ${f.ordinal}: original=${o} rebuilt=${r} delta=${f.delta ?? "-"} shape=${f.shape ?? "-"}\n`,
      );
    }
  }
  return 0;
}

interface SeamsArgs {
  readonly help: boolean;
  readonly bundle: string | undefined;
  readonly rn: string | undefined;
  readonly platform: "ios" | "android" | undefined;
  readonly json: boolean;
}

function parseSeamsArgs(argv: readonly string[]): SeamsArgs {
  let help = false;
  let bundle: string | undefined;
  let rn: string | undefined;
  let platform: "ios" | "android" | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--rn") rn = argv[++i];
    else if (a === "--platform") {
      const v = argv[++i];
      if (v === "ios" || v === "android") platform = v;
    } else if (a === "--json") json = true;
    else if (bundle === undefined && !a.startsWith("-")) bundle = a;
  }
  return { help, bundle, rn, platform, json };
}

async function runSeamsCmd(argv: readonly string[]): Promise<number> {
  const args = parseSeamsArgs(argv);
  if (args.help || args.bundle === undefined || args.rn === undefined || args.platform === undefined) {
    process.stdout.write(USAGE);
    return args.help ? 0 : 2;
  }
  let bundleBytes: Uint8Array;
  try {
    bundleBytes = new Uint8Array(readFileSync(args.bundle));
    assertRnDirExists(args.rn);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js seams: cannot read input: ${message}\n`);
    return 2;
  }
  let result: Awaited<ReturnType<typeof runSeams>>;
  try {
    result = await runSeams(bundleBytes, { rnDir: args.rn, platform: args.platform });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js seams: could not measure: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js seams ${args.bundle} --rn ${args.rn} --platform ${args.platform}\n`);
  process.stdout.write(`  bundleModules:   ${result.bundleModuleCount}\n`);
  process.stdout.write(`  variantModules:  ${result.variantModuleCount}\n`);
  process.stdout.write(`  neutralModules:  ${result.neutralModuleCount}\n`);
  process.stdout.write(`  hermesc:         ${result.hermescSource}\n`);
  process.stdout.write(`  seams:           ${result.seams.length}\n`);
  for (const s of result.seams) {
    process.stdout.write(`    ${s.name}: module ${s.bundleModuleId ?? "(unknown id)"} (fn ${s.bundleFactoryFunctionIndex}) matches the ${s.matchedPlatform} variant (${s.matchTier})\n`);
  }
  process.stdout.write(`  unclassifiable:  ${result.unclassifiable.length}\n`);
  for (const u of result.unclassifiable) {
    process.stdout.write(`    ${u.name}: ${u.reason}\n`);
  }
  return 0;
}

interface TracePropArgs {
  readonly help: boolean;
  readonly name: string | undefined;
  readonly artifact: string | undefined;
  readonly module: number | undefined;
  readonly all: boolean;
  readonly json: boolean;
}

function parseTracePropArgs(argv: readonly string[]): TracePropArgs {
  let help = false;
  let name: string | undefined;
  let artifact: string | undefined;
  let moduleArg: string | undefined;
  let all = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--artifact") artifact = argv[++i];
    else if (a === "--module") moduleArg = argv[++i];
    else if (a === "--all") all = true;
    else if (a === "--json") json = true;
    else if (name === undefined && !a.startsWith("-")) name = a;
  }
  const module = moduleArg === undefined ? undefined : Number(moduleArg);
  return { help, name, artifact, module, all, json };
}

function tracePropRowLine(r: import("./artifact/trace-prop.ts").TracePropRow): string {
  return `m:${r.module ?? "-"} fn:${r.fn} ${r.kind} n:${r.n}`;
}

async function runTracePropCmd(argv: readonly string[]): Promise<number> {
  const args = parseTracePropArgs(argv);
  if (args.help) {
    process.stdout.write(`hbc2js trace-prop <name> --artifact <dir> [--module N] [--all] [--json]\n`);
    return 0;
  }
  if (args.name === undefined || args.artifact === undefined) {
    process.stderr.write("hbc2js: E_USAGE: trace-prop <name> --artifact <dir> [--module N] [--all] [--json]\n");
    return 2;
  }
  const { ArtifactService } = await import("./artifact/service.ts");
  const { traceProp } = await import("./artifact/trace-prop.ts");
  let svc: InstanceType<typeof ArtifactService>;
  try {
    svc = new ArtifactService(args.artifact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`hbc2js: E_IO: ${message}\n`);
    return 2;
  }
  if (args.module !== undefined && !svc.hasModule(args.module)) {
    process.stderr.write(`hbc2js: E_USAGE: --module ${args.module}: no such module in this artifact (see \`hbc2js query module ${args.module} --artifact <dir>\`)\n`);
    return 2;
  }
  const result = traceProp(svc, args.name, { ...(args.module !== undefined ? { module: args.module } : {}), all: args.all });
  if (args.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js trace-prop ${args.name}\n`);
  process.stdout.write(`  note: ${result.note}\n`);
  if (!result.found) {
    process.stdout.write(`  no string literal named "${args.name}" found in this artifact's string table\n`);
    return 0;
  }
  for (const r of result.rows) process.stdout.write(`  ${tracePropRowLine(r)}\n`);
  const tl = truncationLine(result.total, result.rows.length, "--all");
  if (tl !== null) process.stdout.write(`  ${tl}\n`);
  process.stdout.write(`  total:${result.total}\n`);
  return 0;
}

interface ScreensArgs {
  readonly help: boolean;
  readonly artifact: string | undefined;
  readonly all: boolean;
  readonly json: boolean;
}

function parseScreensArgs(argv: readonly string[]): ScreensArgs {
  let help = false;
  let artifact: string | undefined;
  let all = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--artifact") artifact = argv[++i];
    else if (a === "--all") all = true;
    else if (a === "--json") json = true;
  }
  return { help, artifact, all, json };
}

async function runScreensCmd(argv: readonly string[]): Promise<number> {
  const args = parseScreensArgs(argv);
  if (args.help) {
    process.stdout.write(`hbc2js screens --artifact <dir> [--all] [--json]\n`);
    return 0;
  }
  if (args.artifact === undefined) {
    process.stderr.write("hbc2js: E_USAGE: screens --artifact <dir> [--all] [--json]\n");
    return 2;
  }
  const { ArtifactService } = await import("./artifact/service.ts");
  const { screens } = await import("./artifact/screens.ts");
  let svc: InstanceType<typeof ArtifactService>;
  try {
    svc = new ArtifactService(args.artifact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`hbc2js: E_IO: ${message}\n`);
    return 2;
  }
  const result = screens(svc, { all: args.all });
  if (args.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js screens\n`);
  process.stdout.write(`  note: ${result.note}\n`);
  process.stdout.write(`  navigators (${result.totalNavigators}):\n`);
  for (const n of result.navigators) process.stdout.write(`    m:${n.module ?? "-"} fn:${n.fn} kind:${n.kind} via:${n.exportName} evidence:${n.evidence}\n`);
  process.stdout.write(`  screens (${result.totalScreens}):\n`);
  for (const s of result.screens) {
    const comp = s.component !== null ? `component:m:${s.component.module}` : `component:none (${s.componentNote})`;
    process.stdout.write(`    ${s.name} registry:m:${s.registryModule} fn:${s.registryFn} ${comp}\n`);
  }
  const tl = truncationLine(result.totalScreens, result.screens.length, "--all");
  if (tl !== null) process.stdout.write(`  ${tl}\n`);
  process.stdout.write(`  navigateSites (${result.totalNavigateSites}, weak evidence only):\n`);
  for (const s of result.navigateSites) process.stdout.write(`    ${s.name} m:${s.module ?? "-"} fn:${s.fn}\n`);
  return 0;
}

interface ActionsArgs {
  readonly help: boolean;
  readonly artifact: string | undefined;
  readonly all: boolean;
  readonly json: boolean;
}

function parseActionsArgs(argv: readonly string[]): ActionsArgs {
  let help = false;
  let artifact: string | undefined;
  let all = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--artifact") artifact = argv[++i];
    else if (a === "--all") all = true;
    else if (a === "--json") json = true;
  }
  return { help, artifact, all, json };
}

async function runActionsCmd(argv: readonly string[]): Promise<number> {
  const args = parseActionsArgs(argv);
  if (args.help) {
    process.stdout.write(`hbc2js actions --artifact <dir> [--all] [--json]\n`);
    return 0;
  }
  if (args.artifact === undefined) {
    process.stderr.write("hbc2js: E_USAGE: actions --artifact <dir> [--all] [--json]\n");
    return 2;
  }
  const { ArtifactService } = await import("./artifact/service.ts");
  const { actions } = await import("./artifact/actions.ts");
  let svc: InstanceType<typeof ArtifactService>;
  try {
    svc = new ArtifactService(args.artifact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`hbc2js: E_IO: ${message}\n`);
    return 2;
  }
  const result = actions(svc, { all: args.all });
  if (args.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js actions\n`);
  process.stdout.write(`  note: ${result.note}\n`);
  process.stdout.write(`  actions (${result.totalActions}):\n`);
  for (const a of result.actions) {
    const creator = a.creator !== null ? `creator:m:${a.creator.module ?? "-"} fn:${a.creator.fn}` : `creator:none (${a.creatorNote})`;
    process.stdout.write(`    ${a.value} ${creator} reducers:${a.reducers.length} dispatchSites:${a.dispatchSites.length}\n`);
  }
  const tl = truncationLine(result.totalActions, result.actions.length, "--all");
  if (tl !== null) process.stdout.write(`  ${tl}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// `hbc2js segregate` — docs/specs/08-segregation.md, milestone 1 (§6). CLI
// shape chosen per that spec's open question 1 (recommendation): a separate
// stage from `--split`/`deps`, so re-running segregation (e.g. after a
// future naming-heuristic milestone) never re-decompiles.
// ---------------------------------------------------------------------------

interface SegregateArgs {
  readonly help: boolean;
  readonly splitDir: string | undefined;
  readonly out: string | undefined;
  readonly depsReport: string | undefined;
  readonly json: boolean;
}

function parseSegregateArgs(argv: readonly string[]): SegregateArgs {
  let help = false;
  let splitDir: string | undefined;
  let out: string | undefined;
  let depsReport: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--deps-report") depsReport = argv[++i];
    else if (a === "--json") json = true;
    else if (!a.startsWith("-") && splitDir === undefined) splitDir = a;
    else if (!a.startsWith("-") && out === undefined) out = a;
  }
  return { help, splitDir, out, depsReport, json };
}

function runSegregateCmd(argv: readonly string[]): number {
  const args = parseSegregateArgs(argv);
  if (args.help || args.splitDir === undefined) {
    process.stdout.write(USAGE);
    return args.help ? 0 : 2;
  }
  const outDir = args.out ?? `${args.splitDir.replace(/\/+$/, "")}-segregated`;
  try {
    const splitFiles = readSplitDir(args.splitDir);
    const deps: DepsReport | null = args.depsReport !== undefined ? (JSON.parse(readFileSync(args.depsReport, "utf8")) as DepsReport) : null;
    const result = segregateSplitTree(splitFiles, deps);
    writeSegregateResult(result, outDir);
    const counts = { src: 0, node_modules: 0, unclassified: 0 };
    for (const m of result.modules) counts[m.bucket]++;
    if (args.json) {
      process.stdout.write(JSON.stringify({ outDir, moduleCount: result.modules.length, counts }, null, 2) + "\n");
    } else {
      process.stdout.write(
        `hbc2js segregate: ${result.modules.length} module(s) -> ${outDir} (src=${counts.src}, node_modules=${counts.node_modules}, unclassified=${counts.unclassified})\n`,
      );
      if (args.depsReport === undefined) {
        process.stderr.write(
          `hbc2js segregate: no --deps-report given; navigator/screen names came from call/config shape alone (lower confidence); modules with no name signal landed in _unclassified/ (no library/src guess without classify.ts's verdict)\n`,
        );
      }
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(JSON.stringify({ error: message }) + "\n");
    else process.stderr.write(`hbc2js segregate: ${message}\n`);
    return 3;
  }
}

// ---------------------------------------------------------------------------
// `hbc2js export` — docs/specs/29-export.md §2: a bundle becomes a buildable
// React Native project tree (`--substitute none` only).
// ---------------------------------------------------------------------------

const EXPORT_USAGE = `usage: hbc2js export <bundle.hbc> --out <dir> [options]

Writes a buildable React Native project tree for the bundle (docs/specs/29-export.md).

  --out <dir>             the project directory to write (required; must be empty or new)
  --overwrite             write into a non-empty --out
  --tier passes|flat|jsx  per-module rendering: readable passes (default), flat, or passes + JSX recovery
  --substitute none|safe  swap recognised dependency packages for npm installs (default safe)
  --deps-report <file>    use this deps report (JSON) instead of the offline deps run
  --app-name <name>       the app name for package.json / app.json (default: recovered from the bundle)
  --rn-version <x.y.z>    the react-native version to pin (default: detected)
  --instrument=modules    add per-module boot timing to the tree (needed for equiv --boot; without it a hint is printed)
  --json                  print EXPORT.json's manifest on stdout instead of progress lines
  -h, --help              print this help

Environment: HBC2JS_WORKERS=<n> render threads (default: by cores and memory);
HBC2JS_HEAP_REEXEC=0 keeps Node's heap limit as is.
Two exports into the same --out at once are refused (lock file <dir>.hbc2js.lock).
`;

interface ExportArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly out: string | undefined;
  readonly overwrite: boolean;
  readonly tier: ExportTier;
  readonly appName: string | undefined;
  readonly rnVersion: string | undefined;
  readonly depsReportPath: string | undefined;
  readonly json: boolean;
  readonly substitute: SubstituteMode;
  readonly instrument: string | undefined;
}

function parseExportArgs(argv: readonly string[]): ExportArgs {
  let help = false;
  let input: string | undefined;
  let out: string | undefined;
  let overwrite = false;
  let tier: ExportTier = "passes";
  let appName: string | undefined;
  let rnVersion: string | undefined;
  let depsReportPath: string | undefined;
  let json = false;
  let substitute: SubstituteMode = "safe";
  let instrument: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--out") out = argv[++i];
    else if (a === "--overwrite") overwrite = true;
    else if (a === "--tier") tier = argv[++i] as ExportTier;
    else if (a === "--app-name") appName = argv[++i];
    else if (a === "--rn-version") rnVersion = argv[++i];
    else if (a === "--deps-report") depsReportPath = argv[++i];
    else if (a === "--json") json = true;
    else if (a === "--substitute") substitute = argv[++i] as SubstituteMode;
    else if (a.startsWith("--instrument=")) instrument = a.slice("--instrument=".length);
    else if (input === undefined && !a.startsWith("-")) input = a;
  }
  return { help, input, out, overwrite, tier, appName, rnVersion, depsReportPath, json, substitute, instrument };
}

async function runExportCmd(argv: readonly string[]): Promise<number> {
  const args = parseExportArgs(argv);
  if (!args.json) enableProgress("export");
  if (args.help || args.input === undefined || args.out === undefined) {
    process.stdout.write(EXPORT_USAGE);
    return args.help ? 0 : 2;
  }
  if (args.tier !== "passes" && args.tier !== "flat" && args.tier !== "jsx") {
    process.stderr.write(`hbc2js export: --tier must be one of passes|flat|jsx (got ${args.tier})\n`);
    return 2;
  }
  if (args.substitute !== "none" && args.substitute !== "safe") {
    process.stderr.write(`hbc2js export: --substitute must be one of none|safe (got ${args.substitute})\n`);
    return 2;
  }
  if (args.instrument !== undefined && args.instrument !== "modules") {
    process.stderr.write(`hbc2js export: --instrument must be "modules" (got ${args.instrument})\n`);
    return 2;
  }
  let lock: OutLock;
  try {
    lock = acquireOutLock(args.out, "hbc2js export");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js export: ${message}\n`);
    return 2;
  }
  try {
    // Fail before minutes of work, not after (writeExportResult checks again).
    if (!args.overwrite && existsSync(args.out) && readdirSync(args.out).length > 0) {
      throw new Hbc2jsError(ErrorCode.E_USAGE, `export: ${args.out} already exists and is not empty (pass --overwrite)`);
    }
    const depsReport = args.depsReportPath !== undefined ? (JSON.parse(readFileSync(args.depsReportPath, "utf8")) as DepsReport) : undefined;
    const result = await exportBundleProject(args.input, {
      tier: args.tier,
      substitute: args.substitute,
      ...(args.appName !== undefined ? { appName: args.appName } : {}),
      ...(args.rnVersion !== undefined ? { rnVersion: args.rnVersion } : {}),
      ...(depsReport !== undefined ? { depsReport } : {}),
      ...(args.instrument === "modules" ? { instrument: "modules" as const } : {}),
    });
    writeExportResult(result.files, args.out, args.overwrite);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
    } else {
      const counts = result.manifest["counts"] as Record<string, unknown>;
      process.stdout.write(`hbc2js export: ${counts["modules"]} module(s) -> ${args.out}\n`);
      if (args.instrument !== "modules") {
        process.stdout.write(
          `hbc2js export: this tree is not boot-provable as written; re-export with --instrument=modules (and --substitute none), then run \`hbc2js equiv --boot <original.hbc> ${args.out}\`\n`,
        );
      }
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (args.json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js export: ${message}\n`);
    return e instanceof Hbc2jsError ? exitCodeFor(e.code) : 3;
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Naming overlay (Design D) — `hbc2js name …` and `hbc2js render`.
// docs/RENAME.md.
// ---------------------------------------------------------------------------

/** Grab `--flag value`; returns undefined when absent. */
function flagValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function defaultStorePath(hbc: string | undefined, store: string | undefined): string {
  if (store !== undefined) return store;
  if (hbc !== undefined) return `${hbc}.names.json`;
  fail(ErrorCode.E_USAGE, "name/render: give --store <path> or --hbc <input.hbc>", 2, false);
}

/** The whole-bundle analysis every `name`/`render`/readability verb starts
 *  from. Goes through the worker pool: the module analysis itself is identical to `analyseModule(module,
 *  { strictEnv: true })`, and the per-function stage-A work the first
 *  `rawFrameBodies` would otherwise do on one core is precomputed across
 *  cores. `HBC2JS_WORKERS=1` takes the exact serial path. */
async function buildAnalysis(hbc: string): Promise<ReturnType<typeof analyseModule>> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(hbc);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${hbc}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  return analyseModuleParallel(new Uint8Array(bytes), { strictEnv: true });
}

/** The token-minimal record line (spec §10): `{42,7} userInput [med llm gate:passed]`. */
function recordLine(r: NameRecord): string {
  const id = r.id.kind === "reg" ? shortForm(r.id) : `{fn:${r.id.fn}}`;
  return `${id} ${r.name} [${r.confidence} ${r.source} gate:${r.gate}]`;
}

async function runNameOverlay(argv: readonly string[]): Promise<void> {
  const sub = argv[0];
  const rest = argv.slice(1);
  const json = rest.includes("--json");
  const hbc = flagValue(rest, "--hbc");
  const storePath = defaultStorePath(hbc, flagValue(rest, "--store"));

  if (sub === "set") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    const name = rest[2];
    if (!Number.isInteger(fn) || !Number.isInteger(reg) || name === undefined || name.startsWith("-")) {
      fail(ErrorCode.E_USAGE, "name set <fn> <reg> <newName> [--conf ...] [--evidence <s>] [--override] [--hbc <in.hbc>]", 2, json);
    }
    if (hbc === undefined) fail(ErrorCode.E_USAGE, "name set requires --hbc <input.hbc> to run the reuse gate", 2, json);
    const confidence = (flagValue(rest, "--conf") ?? "med") as Confidence;
    const evidence = flagValue(rest, "--evidence") ?? "";
    const source = (flagValue(rest, "--source") ?? "human") as Source;
    const override = rest.includes("--override");
    const store = OverlayStore.load(storePath, hbc);
    const svc = new NameService(await buildAnalysis(hbc), store);
    const outcome = svc.setName(regId(fn, reg), name, { confidence, evidence, source, override });
    if (!outcome.ok) {
      const hint = outcome.overridable ? " (use --override to force)" : "";
      if (json) process.stdout.write(JSON.stringify({ ok: false, id: { fn, reg }, name, reason: outcome.reason, overridable: outcome.overridable }) + "\n");
      else process.stderr.write(`refused ${shortForm(regId(fn, reg))} ${name} [${outcome.reason}]${hint}\n`);
      process.exit(3);
    }
    store.save(storePath);
    const r = outcome.result.record;
    if (json) process.stdout.write(JSON.stringify(r) + "\n");
    else process.stdout.write(`named ${shortForm(regId(fn, reg))} → ${r.name} [${r.confidence}, gate:${r.gate}]\n`);
    process.exit(0);
  }

  if (sub === "get") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) fail(ErrorCode.E_USAGE, "name get <fn> <reg>", 2, json);
    const store = OverlayStore.load(storePath, hbc);
    const r = store.getName(regId(fn, reg));
    if (r === null) {
      if (json) process.stdout.write("null\n");
      else process.stdout.write(`${shortForm(regId(fn, reg))} unnamed (r${reg})\n`);
      process.exit(0);
    }
    if (json) process.stdout.write(JSON.stringify(r) + "\n");
    else process.stdout.write(`${recordLine(r)}\n`);
    process.exit(0);
  }

  if (sub === "revert") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) fail(ErrorCode.E_USAGE, "name revert <fn> <reg> [--to <ts>]", 2, json);
    const store = OverlayStore.load(storePath, hbc);
    const to = flagValue(rest, "--to");
    const now = store.revert(regId(fn, reg), to);
    store.save(storePath);
    const target = now === null ? `r${reg}` : now.name;
    if (json) process.stdout.write(JSON.stringify({ id: { fn, reg }, name: now?.name ?? null }) + "\n");
    else process.stdout.write(`reverted ${shortForm(regId(fn, reg))} → ${target}\n`);
    process.exit(0);
  }

  if (sub === "search") {
    const store = OverlayStore.load(storePath, hbc);
    const fnFilter = flagValue(rest, "--fn");
    const results = store.search({
      ...(flagValue(rest, "--conf") !== undefined ? { confidence: flagValue(rest, "--conf") as Confidence } : {}),
      ...(flagValue(rest, "--source") !== undefined ? { source: flagValue(rest, "--source") as Source } : {}),
      ...(flagValue(rest, "--gate") !== undefined ? { gate: flagValue(rest, "--gate") as "passed" | "overridden" } : {}),
      ...(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}),
      ...(flagValue(rest, "--text") !== undefined ? { text: flagValue(rest, "--text")! } : {}),
    });
    if (json) process.stdout.write(JSON.stringify(results) + "\n");
    else for (const r of results) process.stdout.write(`${recordLine(r)}\n`);
    process.exit(0);
  }

  // `name list <fn>` / `name context <fn> <reg>` — P2.1a(b), docs/specs/
  // 10-artifact-format.md §3.1. Live verbs: served from the warm gate/frame
  // computation over the bundle itself, not from the index files (§3.3).
  if (sub === "list") {
    const fn = Number(rest[0]);
    if (!Number.isInteger(fn) || hbc === undefined) fail(ErrorCode.E_USAGE, "name list <fn> --hbc <input.hbc> [--store <path>]", 2, json);
    const frames = rawFrameBodies(await buildAnalysis(hbc));
    const overlayStore = existsSync(storePath) ? OverlayStore.load(storePath, hbc) : undefined;
    const rows = listNameable(frames, fn, overlayStore);
    if (json) process.stdout.write(JSON.stringify(rows) + "\n");
    else for (const r of rows) process.stdout.write(`r${r.reg} uses:${r.uses} role:${r.role} named:${r.named ?? "-"}\n`);
    process.exit(0);
  }
  if (sub === "context") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg) || hbc === undefined) fail(ErrorCode.E_USAGE, "name context <fn> <reg> --hbc <input.hbc> [--store <path>]", 2, json);
    const frames = rawFrameBodies(await buildAnalysis(hbc));
    const CONTEXT_CAP = 40;
    const rows = contextSites(frames, fn, reg);
    const shown = rows.slice(0, CONTEXT_CAP);
    if (json) process.stdout.write(JSON.stringify({ rows: shown, total: rows.length }) + "\n");
    else {
      for (const r of shown) process.stdout.write(`${r}\n`);
      if (rows.length > shown.length) process.stdout.write(`… ${rows.length - shown.length} more; use --all\n`);
    }
    process.exit(0);
  }

  fail(ErrorCode.E_USAGE, "name <set|get|revert|search|list|context|llm-fill> …", 2, json);
}

// ---------------------------------------------------------------------------
// `hbc2js name llm-fill <input.hbc>` — spec 28 section 3/9.7: the batch CLI
// that drains the naming pass over every nameable register in a bundle. Same
// core (`runNamePass`) the spec-23 workers use with backend `haiku` (spec 28
// section 5, "one core, two callers").
// ---------------------------------------------------------------------------

/** Every nameable, not-yet-named register in `fn`, as ONE `NamePassFunctionTarget`
 *  (spec 28 section 9.1: one model call per function, not per register) --
 *  the default for `name llm-fill`. `renderFn` is `decompileFunction`'s
 *  scoped single-function render (BUGS 2026-09-11 "render() is O(whole-bundle)
 *  per call": this is what stopped calling `NameService.render({fn})`, which
 *  re-emits the whole module per call). Returns `[]` when `fn` has nothing
 *  left to name. */
function llmFillTargetsForFn(
  frames: ReadonlyMap<number, readonly Stmt[]>,
  store: OverlayStore,
  fn: number,
  renderFn: (fn: number) => string,
): readonly NamePassTarget[] {
  const nameable = listNameable(frames, fn, store).filter((reg) => reg.named === null); // spec 28 section 2: never rename an already-named slot
  if (nameable.length === 0) return [];
  const source = renderFn(fn);
  const ids = nameable.map((reg) => regId(fn, reg.reg));
  return [{ kind: "suggest-name", fn, regs: ids, context: { fn, targets: ids.map((id) => shortForm(id)), hints: bindingHints(source, fn, ids), source } }];
}

/** `--per-register`'s old landing-1 shape: one `NamePassTarget` (one backend
 *  call) per nameable register, kept for the tests and calling patterns that
 *  still want it. */
function llmFillTargetsForFnPerRegister(
  frames: ReadonlyMap<number, readonly Stmt[]>,
  store: OverlayStore,
  fn: number,
  renderFn: (fn: number) => string,
): readonly NamePassTarget[] {
  const nameable = listNameable(frames, fn, store);
  if (nameable.length === 0) return [];
  const source = renderFn(fn);
  const out: NamePassTarget[] = [];
  for (const reg of nameable) {
    if (reg.named !== null) continue;
    const id = regId(fn, reg.reg);
    out.push({ bindingId: id, kind: "suggest-name", context: { target: shortForm(id), fn, reg: reg.reg, source } });
  }
  return out;
}

function llmFillBackend(argv: readonly string[], json: boolean): WorkerBackend {
  const explicit = flagValue(argv, "--backend");
  let id;
  try {
    id = resolveBackendId(explicit, process.env);
  } catch (e) {
    fail(ErrorCode.E_USAGE, e instanceof Error ? e.message : String(e), 2, json);
  }
  if (id === "replay") {
    const recording = flagValue(argv, "--recording");
    if (recording === undefined) fail(ErrorCode.E_USAGE, "name llm-fill --backend replay requires --recording <file>", 2, json);
    return backendForId(id, { env: process.env, recordingPath: recording });
  }
  try {
    return backendForId(id, { env: process.env });
  } catch (e) {
    if (e instanceof BackendSelectionError) fail(ErrorCode.E_USAGE, e.message, 2, json);
    throw e;
  }
}

async function runNameLlmFill(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv.includes("--help")) {
    process.stdout.write(
      "Usage: hbc2js name llm-fill <input.hbc> [--backend claude-cli|haiku|replay|heuristic|fake] [--budget-tokens N] [--recording <file>] [--only src] [--store <path>] [--per-register]\n",
    );
    return 0;
  }
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "name llm-fill <input.hbc> [--backend claude-cli|haiku|replay|heuristic|fake] [--budget-tokens N] [--recording <file>] [--only src] [--store <path>] [--per-register]",
      2,
      json,
    );
  }
  const budgetRaw = flagValue(argv, "--budget-tokens");
  const budgetTokens = budgetRaw !== undefined ? Number(budgetRaw) : undefined;
  const perRegister = argv.includes("--per-register");
  const onlyArg = flagValue(argv, "--only");
  if (onlyArg !== undefined && onlyArg !== "src") {
    fail(ErrorCode.E_USAGE, `name llm-fill: --only must be "src", got ${onlyArg}`, 2, json);
  }
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  // Scoped per-function render, not `service.render({fn})` (BUGS 2026-09-11):
  // reads `hbc`'s own bytes once, independent of `buildAnalysis`'s copy.
  const bytes = readFileSync(hbc);

  let analysis: ReturnType<typeof analyseModule>;
  let allowedFns: ReadonlySet<number> | null = null;
  let serviceStrictEnv = true;
  if (onlyArg === "src") {
    const scope = await computeSrcScope(hbc, bytes);
    analysis = scope.analysis;
    allowedFns = scope.srcFns;
    serviceStrictEnv = false;
    if (!json) {
      process.stderr.write(`name llm-fill: --only src selected ${String(scope.srcModuleCount)}/${String(scope.totalModuleCount)} module(s)\n`);
    }
  } else {
    analysis = await buildAnalysis(hbc);
  }
  const store = OverlayStore.load(storePath, hbc);
  const service = new NameService(analysis, store, { strictEnv: serviceStrictEnv });
  const frames = rawFrameBodies(analysis, { strictEnv: serviceStrictEnv });
  const backend = llmFillBackend(argv, json);
  const preparedForRender = prepareModule(bytes, { strictEnv: false });
  const renderFn = (fn: number): string => decompileFunction(bytes, fn, { strictEnv: false, prepared: preparedForRender }).code;

  const totalFnsToConsider = allowedFns !== null ? allowedFns.size : analysis.module.functions.length;
  let fnsConsidered = 0;
  const collectionProgressEvery = Math.max(1, Math.floor(totalFnsToConsider / 20));
  const targets: NamePassTarget[] = [];
  for (let fn = 0; fn < analysis.module.functions.length; fn++) {
    if (allowedFns !== null && !allowedFns.has(fn)) continue;
    fnsConsidered += 1;
    targets.push(...(perRegister ? llmFillTargetsForFnPerRegister(frames, store, fn, renderFn) : llmFillTargetsForFn(frames, store, fn, renderFn)));
    if (!json && (fnsConsidered % collectionProgressEvery === 0 || fnsConsidered === totalFnsToConsider)) {
      process.stderr.write(`name llm-fill: collecting ${String(fnsConsidered)}/${String(totalFnsToConsider)} function(s) (${String(targets.length)} target(s) so far)\n`);
    }
  }
  if (!json) process.stderr.write(`name llm-fill: ${String(targets.length)} target(s) collected, starting the naming pass\n`);

  const onProgress = json
    ? undefined
    : (p: { readonly index: number; readonly total: number; readonly target: NamePassTarget }): void => {
        const t = p.target;
        const label = "regs" in t ? `fn ${String(t.fn)} (${String(t.regs.length)} reg(s))` : `fn ${String(t.context["fn"])} r${String(t.context["reg"])}`;
        process.stderr.write(`name llm-fill: target ${String(p.index + 1)}/${String(p.total)}: ${label}\n`);
      };

  const result = await runNamePass(targets, {
    backend,
    service,
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(onProgress !== undefined ? { onProgress } : {}),
  });
  store.save(storePath);
  const named = namedCount(result.outcomes);
  const summary = {
    targets: targets.length,
    named,
    droppedUnknownNames: result.droppedUnknownNames,
    tokensUsed: result.tokensUsed,
    stoppedAtBudget: result.stoppedAtBudget,
    equiv: result.equiv.verdict,
  };
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    process.stdout.write(
      `named ${String(named)}/${String(targets.length)} targets (tokens ${String(result.tokensUsed)}, equiv ${result.equiv.verdict}` +
        `${result.stoppedAtBudget ? ", budget-stopped" : ""})\n`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// `hbc2js readability rewrite <input.hbc> --fn N --code <file>` — spec 28
// section 9.7's `readability rewrite` verb, landing 2. The candidate comes
// from a FILE, not from the network: whoever produced it (the Haiku backend,
// another agent, a human) is irrelevant to the gate, which only ever asks the
// equivalence oracle. Exit 0 = accepted, 1 = rejected, 2 = usage.
// ---------------------------------------------------------------------------
async function runReadabilityRewrite(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "readability rewrite <input.hbc> --fn N --code <candidate.js> [--evidence <text>] [--out <sidecar.json>] [--out-js <file>] [--fuzz N] [--json]",
      2,
      json,
    );
  }
  const fnRaw = flagValue(argv, "--fn");
  const codePath = flagValue(argv, "--code");
  if (fnRaw === undefined || codePath === undefined) {
    fail(ErrorCode.E_USAGE, "readability rewrite needs --fn <index> and --code <candidate.js>", 2, json);
  }
  const fn = Number(fnRaw);
  if (!Number.isInteger(fn) || fn < 0) fail(ErrorCode.E_USAGE, `readability rewrite --fn must be a function index, got ${String(fnRaw)}`, 2, json);
  const fuzzRaw = flagValue(argv, "--fuzz");
  const faithful = decompile(readFileSync(hbc)).code;
  const proposal: RewriteProposal = {
    fn,
    code: readFileSync(codePath as string, "utf8"),
    confidence: "med",
    evidence: flagValue(argv, "--evidence") ?? `${codePath as string}`,
  };
  const attempt = await gateRewrite(proposal, {
    faithfulCode: faithful,
    hbcPath: hbc,
    outputPath: flagValue(argv, "--out-js") ?? `${hbc}.js`,
    ...(fuzzRaw !== undefined ? { fuzz: Number(fuzzRaw) } : {}),
  });
  const outJs = flagValue(argv, "--out-js");
  if (attempt.accepted && outJs !== undefined) writeFileSync(outJs, attempt.code);
  const sidecar = flagValue(argv, "--out");
  if (attempt.record !== undefined && sidecar !== undefined) writeFileSync(sidecar, rewriteSidecar([attempt.record]));
  if (json) {
    process.stdout.write(`${JSON.stringify({ fn, verdict: attempt.verdict, accepted: attempt.accepted, detail: attempt.detail, equiv: attempt.proof ?? null })}\n`);
  } else {
    process.stdout.write(`${attempt.verdict} — ${attempt.detail}\n`);
    if (!attempt.accepted) process.stdout.write("the faithful decompile is unchanged\n");
  }
  return attempt.accepted ? 0 : 1;
}

// ---------------------------------------------------------------------------
// `hbc2js readability review <input.hbc> [--adversarial]` — spec 28 section
// 9.7's `readability review` verb (landing 5). Reviews the LLM-sourced
// suggestions already sitting in the overlay store (section 1d's queue);
// `--adversarial` runs section 1b step 8's re-check over the high-value ones
// (security-relevant via `--security-relevant fn:reg,...`, or `high`
// confidence) and demotes any `misleading` verdict in place. Never touches
// the network on its own -- `--backend haiku` is the only path that can, same
// as `name llm-fill`.
// ---------------------------------------------------------------------------
function parseSecurityRelevantFlag(argv: readonly string[]): ReadonlySet<string> {
  const raw = flagValue(argv, "--security-relevant");
  if (raw === undefined || raw.trim() === "") return new Set();
  const out = new Set<string>();
  for (const pair of raw.split(",")) {
    const [fnRaw, regRaw] = pair.split(":");
    const fn = Number(fnRaw);
    const reg = Number(regRaw);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) continue;
    out.add(bindingKey(regId(fn, reg)));
  }
  return out;
}

async function runReadabilityReview(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const adversarial = argv.includes("--adversarial");
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "readability review <input.hbc> [--adversarial] [--backend haiku|replay|heuristic] [--recording <file>] [--security-relevant fn:reg,...] [--store <path>] [--json]",
      2,
      json,
    );
  }
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  const store = OverlayStore.load(storePath, hbc);
  const suggested = store.search({ source: "llm" });

  let flagged = 0;
  if (adversarial && suggested.length > 0) {
    const backend = llmFillBackend(argv, json);
    const securityRelevant = parseSecurityRelevantFlag(argv);
    const targets = suggested.map((r) => ({
      targetId: bindingKey(r.id),
      proposedName: r.name,
      confidence: r.confidence,
      evidence: r.evidence,
      securityRelevant: securityRelevant.has(bindingKey(r.id)),
    }));
    const verdicts = await runAdversarialRecheck(targets, backend);
    const byId = new Map(suggested.map((r) => [bindingKey(r.id), r]));
    for (const v of verdicts) {
      if (!v.misleading) continue;
      const record = byId.get(v.targetId);
      if (record === undefined) continue;
      const flaggedEvidence = `[flagged: misleading] ${v.rationale} (was: ${record.evidence})`;
      if (store.demote(record.id, { confidence: "low", evidence: flaggedEvidence }) !== null) flagged += 1;
    }
    store.save(storePath);
  }
  const summary = { reviewed: suggested.length, adversarial, flagged };
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else process.stdout.write(`reviewed ${String(suggested.length)} suggested name(s)${adversarial ? `, flagged ${String(flagged)} misleading` : ""}\n`);
  return 0;
}

async function runReadabilityAgentCmd(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write(
      "Usage: hbc2js readability agent <project> --module M | --fn N | --file <path> --hbc <bundle.hbc> [--llm-backend <id>] [--model <m>] [--max-turns N] [--budget-tokens N] [--json]\n",
    );
    return argv.includes("--help") ? 0 : 2;
  }
  const moduleRaw = flagValue(argv, "--module");
  const fnRaw = flagValue(argv, "--fn");
  const file = flagValue(argv, "--file");
  const scope = {
    ...(moduleRaw !== undefined ? { module: Number(moduleRaw) } : {}),
    ...(fnRaw !== undefined ? { fn: Number(fnRaw) } : {}),
    ...(file !== undefined ? { file } : {}),
  };
  if (Object.keys(scope).length !== 1) {
    fail(ErrorCode.E_USAGE, "readability agent needs exactly one of --module <id>, --fn <id>, --file <path>", 2, json);
  }
  const hbc = flagValue(argv, "--hbc");
  const llmBackend = flagValue(argv, "--llm-backend");
  const model = flagValue(argv, "--model");
  const maxTurnsRaw = flagValue(argv, "--max-turns");
  const budgetRaw = flagValue(argv, "--budget-tokens");
  try {
    const result = await runReadabilityAgent({
      projectDir,
      scope,
      ...(hbc !== undefined ? { hbc } : {}),
      ...(llmBackend !== undefined ? { llmBackend } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxTurnsRaw !== undefined ? { maxTurns: Number(maxTurnsRaw) } : {}),
      ...(budgetRaw !== undefined ? { budgetTokens: Number(budgetRaw) } : {}),
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`${result.resultText}\n`);
      process.stdout.write(`--- end-of-run check ---\n`);
      process.stdout.write(`tool calls: ${String(result.toolCalls)}\n`);
      process.stdout.write(`wrote ${String(result.written.length)} suggestion(s) (all tier:suggested)\n`);
      for (const item of result.written) {
        if (item.kind === "name") process.stdout.write(`  name: ${item.bindingId} -> ${item.name}\n`);
      }
      if (result.equiv !== undefined) process.stdout.write(`tree equiv: ${result.equiv.verdict} — ${result.equiv.why}\n`);
      process.stdout.write(`tokens in/out: ${String(result.usage.tokensIn ?? 0)}/${String(result.usage.tokensOut ?? 0)}\n`);
    }
    // item 3d: zero tool calls (or a crashed/timed-out child) is a failure,
    // not a quiet success -- `result.exitCode` already folds both in.
    return result.exitCode === 0 ? 0 : 1;
  } catch (e) {
    const message = e instanceof AgentDriverError || e instanceof Error ? e.message : String(e);
    if (json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js readability agent: ${message}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// `hbc2js query <verb> …` — docs/specs/10-artifact-format.md §3. A thin
// formatting wrapper over `ArtifactService`; the caps + truncation markers
// here are the CLI's own presentation of §3.1's bounds, never a second
// source of truth for them (the service already slices to the cap).
// ---------------------------------------------------------------------------
function edgeLine(e: {
  readonly fn: number | string;
  readonly file: string | null;
  readonly line: number | null;
  readonly kind: string;
  readonly why?: string;
  readonly confidence?: "points-to";
  readonly exportName?: string;
  readonly module?: number;
}): string {
  const loc = e.file !== null && e.line !== null ? `${e.file}:${e.line}` : "";
  const target = typeof e.fn === "number" ? `fn:${e.fn}` : e.fn;
  const why = e.why !== undefined ? ` why:${e.why}` : "";
  // §14.4: a points-to edge is marked so it can never read as a direct edge.
  const pt = e.confidence === undefined ? "" : ` confidence:${e.confidence} via:m:${e.module ?? "-"}.${e.exportName ?? "-"}`;
  return [target, loc, e.kind + why + pt].filter((s) => s.length > 0).join(" ");
}

/** `query object-tables` text output shows at most this many members per
 *  table before `… (+n more)` — the inventory is a map of the bundle, not a
 *  dump (spec 10 §3.1). */
const MEMBER_LINES = 20;

function truncationLine(total: number, shown: number, hint: string): string | null {
  if (shown >= total) return null;
  return `… ${total - shown} more; use ${hint}`;
}

function runQuery(argv: readonly string[]): void {
  const verb = argv[0];
  const rest = argv.slice(1).filter((a) => a !== "--all" && a !== "--json");
  const json = argv.includes("--json");
  const all = argv.includes("--all");
  const artifactDir = flagValue(argv, "--artifact");
  const hbc = flagValue(argv, "--hbc");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "query <verb> --artifact <dir> …", 2, json);

  let svc: ArtifactService;
  try {
    svc = new ArtifactService(artifactDir, hbc !== undefined ? { hbc } : {});
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const positional = rest.filter((a) => !a.startsWith("--"));

  try {
    if (verb === "fn") {
      const summary = svc.fn(Number(positional[0]));
      if (json) {
        process.stdout.write(JSON.stringify(summary) + "\n");
      } else {
        process.stdout.write(
          [
            `fn:${summary.fn} name:${summary.name ?? "-"} overlayName:${summary.overlayName ?? "-"}`,
            `module:${summary.module ?? "-"} file:${summary.file ?? "-"}${summary.lines !== null ? `:${summary.lines[0]}-${summary.lines[1]}` : ""}`,
            `params:${summary.params} kind:${summary.kind}`,
            `edges in:${summary.edgesIn} out:${summary.edgesOut} native:${summary.nativeSurfaceCount}`,
            ...(summary.degraded !== null ? [`! degraded: ${summary.degraded}`] : []),
          ].join("\n") + "\n",
        );
      }
    } else if (verb === "who-calls" || verb === "calls-from") {
      const fn = Number(positional[0]);
      const result = verb === "who-calls" ? svc.whoCalls(fn, { all }) : { ...svc.callsFrom(fn, { all }), unknownInScope: undefined };
      if (json) {
        process.stdout.write(JSON.stringify(result) + "\n");
      } else {
        for (const e of result.rows) process.stdout.write(`${edgeLine(e)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
        if ("unknownInScope" in result && result.unknownInScope !== undefined) process.stdout.write(`unknown-callee edges in scope: ${result.unknownInScope}\n`);
      }
    } else if (verb === "who-calls-by-name") {
      // `who-calls-by-name <fn:N>` or `who-calls-by-name --name X` (§14).
      const nameArg = flagValue(argv, "--name");
      const fnArg = positional[0];
      let result;
      if (nameArg !== undefined) {
        result = svc.whoCallsByName({ name: nameArg }, { all });
      } else if (fnArg !== undefined) {
        const fn = fnArg.startsWith("fn:") ? Number(fnArg.slice(3)) : Number(fnArg);
        result = svc.whoCallsByName({ fn }, { all });
      } else {
        fail(ErrorCode.E_USAGE, "query who-calls-by-name <fn:N | --name X> …", 2, json);
        return;
      }
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const n of result.names) {
          if (n.ambiguous) process.stdout.write(`! name "${n.name}" ambiguous: ${n.why}\n`);
          else if (n.sid === null) process.stdout.write(`- name "${n.name}": ${n.why}\n`);
          else process.stdout.write(`# name "${n.name}" (sid:${n.sid})\n`);
        }
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} name:${r.name} ${r.role} n:${r.n} ${r.file ?? "-"}:${r.line ?? "-"} confidence:${r.confidence}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
        if (result.excludedModule !== null) process.stdout.write(`excluded exporting module: ${result.excludedModule}\n`);
      }
    } else if (verb === "object-tables") {
      const num = (flag: string): number | undefined => {
        const v = flagValue(argv, flag);
        return v === undefined ? undefined : Number(v);
      };
      const result = svc.objectTables({
        ...(num("--min-props") !== undefined ? { minProps: num("--min-props")! } : {}),
        ...(num("--string-ratio") !== undefined ? { stringRatio: num("--string-ratio")! } : {}),
        ...(num("--module") !== undefined ? { module: num("--module")! } : {}),
        ...(num("--min-matched") !== undefined ? { minMatched: num("--min-matched")! } : {}),
        ...(num("--limit") !== undefined ? { limit: num("--limit")! } : {}),
        ...(flagValue(argv, "--key") !== undefined ? { key: flagValue(argv, "--key")! } : {}),
        ...(flagValue(argv, "--value") !== undefined ? { value: flagValue(argv, "--value")! } : {}),
        ...(all ? { limit: Number.MAX_SAFE_INTEGER } : {}),
      });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const t of result.tables) {
          process.stdout.write(`fn ${t.fn} @${t.offset}  module ${t.module ?? "-"}  keys=${t.members.length} strings=${t.strings} matched=${t.matched}\n`);
          for (const m of t.members.slice(0, MEMBER_LINES)) {
            process.stdout.write(`  ${m.key}: ${m.kind === "string" ? m.value : m.kind === "computed" ? "<computed>" : `<${m.kind}>`}\n`);
          }
          if (t.members.length > MEMBER_LINES) process.stdout.write(`  … (+${t.members.length - MEMBER_LINES} more)\n`);
        }
        const tl = truncationLine(result.total, result.tables.length, "--limit N or --all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total} scanned:${result.scanned}\n`);
      }
    } else if (verb === "template-injections") {
      const num = (flag: string): number | undefined => {
        const v = flagValue(argv, flag);
        return v === undefined ? undefined : Number(v);
      };
      const result = svc.templateInjections({
        ...(num("--module") !== undefined ? { module: num("--module")! } : {}),
        ...(num("--limit") !== undefined ? { limit: num("--limit")! } : {}),
        all,
      });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) {
          process.stdout.write(
            `fn:${r.fn} @${r.offset} module:${r.module ?? "-"} kind:${r.kind} subs-in-quotes:${r.substitutions}/${r.nSubs} ${r.quote}\n  …${r.prefix}${r.quote}[${r.substitutions} sub${r.substitutions === 1 ? "" : "s"}]${r.quote}${r.suffix}…\n`,
          );
        }
        const tl = truncationLine(result.total, result.rows.length, "--limit N or --all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total} scanned:${result.scanned}\n`);
      }
    } else if (verb === "string") {
      const sid = Number(positional[0]);
      const showFull = argv.includes("--full");
      const { value, uses } = svc.string(sid);
      if (json) {
        process.stdout.write(JSON.stringify({ value, uses }) + "\n");
      } else {
        if (value === undefined) process.stdout.write(`sid:${sid} <no such string>\n`);
        else if ("v" in value) process.stdout.write(`${value.v}\n`);
        else process.stdout.write(showFull ? `${value.head}… [truncated, len:${value.len} sha256:${value.sha256}]\n` : `${value.head}… [head only, len:${value.len}; use --full]\n`);
        for (const u of uses.rows) process.stdout.write(`fn:${u.fn} ${u.role} n:${u.n} module:${svc.moduleOfFn(u.fn) ?? "-"}\n`);
        if (value !== undefined && uses.total === 0) process.stdout.write(`no rows: no function loads sid ${sid} by operand (it may live only in an object/array literal)\n`);
        const tl = truncationLine(uses.total, uses.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
      }
    } else if (verb === "string-uses") {
      const sid = Number(positional[0]);
      const fnFlag = flagValue(argv, "--fn");
      const result = svc.stringUseSites(sid, { ...(fnFlag !== undefined ? { fn: Number(fnFlag) } : {}), all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.fnName ?? "-"} pc:${r.pc} ${r.opcode} ${r.role} module:${r.moduleId ?? "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no use sites of sid ${sid}${fnFlag !== undefined ? ` in fn ${fnFlag}` : ""}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "string-grep") {
      const grep = svc.stringGrep(positional[0] as string, { all });
      // F12: the functions and modules that load each string, so an agent
      // doesn't have to run `query string` once per sid.
      const result = {
        ...grep,
        rows: grep.rows.map((r) => {
          const fns = [...new Set(svc.string(r.sid).uses.rows.map((u) => u.fn))];
          const modules = [...new Set(fns.map((f) => svc.moduleOfFn(f)).filter((m): m is number => m !== null))];
          return { ...r, fns, modules };
        }),
      };
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.sid}  ${r.head}  ${r.uses}  fns:${r.fns.join(",") || "-"}  modules:${r.modules.join(",") || "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no string in this artifact's string table contains ${JSON.stringify(positional[0])}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "global-uses") {
      const result = svc.globalUses(positional[0] as string, { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.access} n:${r.n} ${r.file ?? "-"}:${r.line ?? "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no function reads or writes the global ${JSON.stringify(positional[0])} by name (a call through an alias or a property of another object is not counted)\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "native" && ["modules", "module", "seams", "manifest", "resources"].includes(positional[0] ?? "")) {
      // spec 27 §L5: `query native modules|module <X>|seams|manifest|
      // resources`, over the native/ tables (L1-L4) — a DIFFERENT surface
      // from the legacy `query native --fn N` branch below (that one is
      // spec 10's own JS-side host-access surface, `native.jsonl`; this one
      // reads `native/*.jsonl` -- the APK-ingested tables). Distinguished by
      // the first positional token so both stay reachable.
      const sub = positional[0];
      if (sub === "modules") {
        const result = svc.nativeModules({ all });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const m of result.rows) process.stdout.write(`${m.key} jsName:${m.jsName ?? "-"} kind:${m.kind} firstParty:${m.firstParty ?? "-"} methods:${m.methods.length}\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      } else if (sub === "module") {
        const x = positional[1];
        if (x === undefined) fail(ErrorCode.E_USAGE, "query native module <X> --artifact <dir>", 2, json);
        const result = svc.nativeModule(x as string);
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else if (result === null) process.stdout.write(`no such native module: ${x}\n`);
        else {
          const m = result.module;
          process.stdout.write(`${m.key} jsName:${m.jsName ?? "-"} kind:${m.kind} implClass:${m.implClass} nameEvidence:${m.nameEvidence} firstParty:${m.firstParty ?? "-"}\n`);
          for (const meth of m.methods) process.stdout.write(`  method ${meth.jsName} -> ${meth.nativeMethod}\n`);
          for (const s of result.seams) process.stdout.write(`  seam ${s.key} status:${s.status}\n`);
        }
      } else if (sub === "seams") {
        const status = flagValue(argv, "--status");
        const firstParty = argv.includes("--first-party") ? true : undefined;
        const result = svc.seams({
          ...(status !== undefined ? { status: status as "linked" | "js-only" | "native-only" } : {}),
          ...(firstParty !== undefined ? { firstParty } : {}),
          all,
        });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const s of result.rows) process.stdout.write(`${s.key} status:${s.status} jsName:${s.jsName ?? "-"} native:${s.native?.module ?? "-"} firstParty:${s.firstParty ?? "-"}\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      } else if (sub === "manifest") {
        const result = svc.nativeManifest();
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else if (result === null) process.stdout.write("no native side ingested into this artifact\n");
        else process.stdout.write(`package:${result.package ?? "-"} versionName:${result.versionName ?? "-"} versionCode:${result.versionCode ?? "-"} permissions:${result.permissions.length} components:${result.components.length}\n`);
      } else {
        const key = flagValue(argv, "--key");
        if (key === undefined) fail(ErrorCode.E_USAGE, "query native resources --key <re> --artifact <dir>", 2, json);
        const result = svc.nativeResources(key as string, { all });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const r of result.rows) process.stdout.write(`${r.key} = ${JSON.stringify(r.value)} [${r.config}]\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      }
    } else if (verb === "native") {
      const fnFilter = flagValue(argv, "--fn");
      const result = svc.native({ ...(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}), all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.surface} ${r.name} n:${r.n}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "module") {
      const result = svc.module(Number(positional[0]));
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else
        process.stdout.write(
          `file:${result.file ?? "-"}\ndeps:${result.deps.join(",") || "-"}\ndependents:${result.dependents.join(",") || "-"}\nownedFnCount:${result.ownedFnCount}\n`,
        );
    } else if (verb === "source") {
      const fn = Number(positional[0]);
      const linesArg = flagValue(argv, "--lines");
      const range = linesArg !== undefined ? (linesArg.split("-").map(Number) as [number, number]) : undefined;
      process.stdout.write(svc.source(fn, range) + "\n");
    } else {
      fail(ErrorCode.E_USAGE, "query <fn|who-calls|who-calls-by-name|calls-from|string|string-uses|string-grep|global-uses|native|object-tables|template-injections|module|source> …", 2, json);
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

// ---------------------------------------------------------------------------
// `hbc2js project <verb> …` — docs/specs/11-project-store.md §3, §7 step 5.
// A thin formatting wrapper over `ProjectService`, same split as `query`'s
// CLI is over `ArtifactService` — the caps/truncation markers here present
// `ProjectService`'s already-bounded row sets, never a second source of
// truth for the §3.1 caps.
// ---------------------------------------------------------------------------
function requireProv(argv: readonly string[], json: boolean): Provenance {
  const source = flagValue(argv, "--prov-source");
  const who = flagValue(argv, "--prov-who");
  const run = flagValue(argv, "--prov-run");
  if (source === undefined || who === undefined || !["human", "llm", "tool"].includes(source)) {
    fail(ErrorCode.E_USAGE, "project <write-verb>: needs --prov-source <human|llm|tool> --prov-who <id> [--prov-run <id>]", 2, json);
  }
  return { source: source as Provenance["source"], who, ...(run !== undefined ? { run } : {}) };
}

/** `--evidence ref=role` (repeatable); `=` is unambiguous against the ref
 *  vocabulary's own `:`-separated prefixes (`fn:`/`reg:F:R`/`sid:`/`mod:`/
 *  `trace:`/`fuzz:`/`repro:`, none of which contain `=`). */
function parseEvidence(argv: readonly string[]): readonly EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--evidence" && i + 1 < argv.length) {
      const raw = argv[i + 1] as string;
      const eq = raw.indexOf("=");
      refs.push(eq >= 0 ? { ref: raw.slice(0, eq), role: raw.slice(eq + 1) } : { ref: raw, role: "context" });
    }
  }
  return refs;
}

function annotationLine(row: AnnotationRow): string {
  if (row.type === "tag") return `tag ${row.record.tag} ${provLine(row.record.prov)}${row.record.note !== undefined ? ` "${row.record.note}"` : ""}`;
  if (row.type === "comment") return `comment${row.record.range !== undefined ? ` L${row.record.range.line}` : ""} "${row.record.body.slice(0, 60)}"`;
  const rf: ResolvedFinding = row.record;
  return `finding#${rf.record.rid} ${rf.record.severity} ${rf.status} "${rf.record.claim.slice(0, 40)}"`;
}

function provLine(prov: Provenance): string {
  return prov.run !== undefined ? `${prov.source}@${prov.run}` : prov.source;
}

function runProject(argv: readonly string[]): void {
  const verb = argv[0];
  const sub = argv[1];
  const json = argv.includes("--json");
  const all = argv.includes("--all");
  const artifactDir = flagValue(argv, "--artifact");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "project <verb> --artifact <dir> …", 2, json);

  let artifact: ArtifactService;
  let svc: ProjectService;
  try {
    artifact = new ArtifactService(artifactDir);
    svc = new ProjectService(artifactDir, artifact);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const rest = argv.slice(verb === "tag" || verb === "finding" || verb === "bookmark" || verb === "comment" ? 2 : 1);
  const positional = rest.filter((a) => !a.startsWith("--"));

  try {
    if (verb === "for-fn") {
      const result = svc.forFn(Number(positional[0]), { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${annotationLine(r)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "tag" && sub === "set") {
      const target = positional[0] as string;
      const tag = positional[1] as Tag;
      const note = flagValue(argv, "--note");
      const prov = requireProv(argv, json);
      const result = svc.setTag(target, tag, prov, note !== undefined ? { note } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "tag" && sub === "get") {
      const result = svc.tagsOn(positional[0] as string);
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.tag} ${provLine(r.prov)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
      }
    } else if (verb === "findings") {
      const tag = flagValue(argv, "--tag");
      const severity = flagValue(argv, "--severity");
      const status = flagValue(argv, "--status");
      const result = svc.findings(
        { ...(tag !== undefined ? { tag: tag as Tag } : {}), ...(severity !== undefined ? { severity: severity as Severity } : {}), ...(status !== undefined ? { status: status as FindingStatus } : {}) },
        { all },
      );
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const rf of result.rows) process.stdout.write(`#${rf.record.rid} ${rf.record.severity} ${rf.status} ${rf.record.target} "${rf.record.claim.slice(0, 40)}"\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "finding" && sub === "show") {
      const rf = svc.finding(positional[0] as string);
      if (rf === null) fail(ErrorCode.E_USAGE, `finding show: no such finding ${positional[0]}`, 2, json);
      if (json) process.stdout.write(JSON.stringify(rf) + "\n");
      else {
        process.stdout.write(`finding#${rf.record.rid} ${rf.record.severity} ${rf.status} ${rf.record.target} valid:${rf.valid}\n`);
        process.stdout.write(`claim: ${rf.record.claim}\n`);
        for (const e of rf.refs) process.stdout.write(`evidence ${e.ref.ref} [${e.ref.role}] resolved:${e.resolved}\n`);
      }
    } else if (verb === "finding" && sub === "add") {
      const target = positional[0] as string;
      const claim = flagValue(argv, "--claim") ?? "";
      const severity = (flagValue(argv, "--severity") ?? "low") as Severity;
      const cwe = flagValue(argv, "--cwe");
      const prov = requireProv(argv, json);
      const evidence = parseEvidence(argv);
      const result = svc.addFinding({ target, claim, severity, evidence, prov, ...(cwe !== undefined ? { cwe } : {}) });
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "finding" && sub === "set-status") {
      const rid = positional[0] as string;
      const to = positional[1] as FindingStatus;
      const prov = requireProv(argv, json);
      const evidence = parseEvidence(argv);
      const result = svc.setFindingStatus(rid, to, evidence, prov);
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "comment" && sub === "add") {
      const target = positional[0] as string;
      const body = flagValue(argv, "--body") ?? "";
      const rangeArg = flagValue(argv, "--range");
      const prov = requireProv(argv, json);
      const range = rangeArg !== undefined ? (rangeArg.includes(":") ? { line: Number(rangeArg.split(":")[0]), col: Number(rangeArg.split(":")[1]) } : { line: Number(rangeArg) }) : undefined;
      const result = svc.addComment(target, body, prov, range !== undefined ? { range } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "comments") {
      const result = svc.comments(Number(positional[0]), { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.rid}${r.range !== undefined ? ` L${r.range.line}` : ""} "${r.body.slice(0, 60)}"\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "bookmark" && sub === "add") {
      const target = positional[0] as string;
      const label = flagValue(argv, "--label");
      const prov = requireProv(argv, json);
      const result = svc.addBookmark(target, prov, label !== undefined ? { label } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "bookmarks") {
      const fnFilter = flagValue(argv, "--fn");
      const result = svc.bookmarks(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}, { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.target}${r.label !== undefined ? ` "${r.label}"` : ""}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "orphans") {
      const result = svc.orphans({ all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) {
          const ctxBits = [r.ctx.name, r.ctx.loc, r.ctx.ownerFn].filter((x) => x !== undefined).join(" ");
          process.stdout.write(`${r.kind}#${r.rid} ${r.target}${ctxBits !== "" ? ` [${ctxBits}]` : ""}\n`);
        }
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "conflicts") {
      const result = svc.conflicts({ all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`conflict#${r.record.rid} ${r.file} ${r.record.target} rids:[${r.record.rids.join(",")}]\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "merge") {
      const otherDir = positional[0];
      if (otherDir === undefined) fail(ErrorCode.E_USAGE, "project merge <otherArtifactDir>", 2, json);
      const result = svc.mergeFrom(otherDir as string);
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else process.stdout.write(`merged ${otherDir}: conflicts:${result.conflictCount}\n`);
    } else if (verb === "stat") {
      const s = svc.stat();
      if (json) process.stdout.write(JSON.stringify(s) + "\n");
      else {
        process.stdout.write(`comments:${s.comments} tags:${s.tags} bookmarks:${s.bookmarks} findings:${s.findings}\n`);
        process.stdout.write(`invalidFindings:${s.invalidFindings} orphans:${s.orphans} conflicts:${s.conflicts}\n`);
      }
    } else {
      fail(
        ErrorCode.E_USAGE,
        "project <for-fn|tag set|tag get|findings|finding show|finding add|finding set-status|comment add|comments|bookmark add|bookmarks|orphans|conflicts|merge <dir>|stat> …",
        2,
        json,
      );
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

/** `hbc2js secrets <verb> --artifact <dir> …` (spec 12 §5). Every verb here
 *  is a read over `SecretsService`'s own bounds (§5's table) — `scan` is the
 *  one verb that writes, and it self-provenances its findings as
 *  `prov.source:"tool"` inside `SecretsService.scan()` (module header), so
 *  unlike `project`'s write verbs this command never needs `--prov-*`
 *  flags. `show`/`hosts`/`paths` need the artifact ROOT `SecretsService`
 *  already resolves against (deliverable 1 of this step's layout fix);
 *  `hosts`/`paths` are honestly empty until the spec-11 tag taxonomy lands
 *  (module header in src/secrets/service.ts) — not a bug in this wiring. */
function runSecrets(argv: readonly string[]): void {
  const verb = argv[0];
  const json = argv.includes("--json");
  const force = argv.includes("--force");
  const artifactDir = flagValue(argv, "--artifact");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "secrets <verb> --artifact <dir> …", 2, json);

  let svc: SecretsService;
  try {
    // Open the same ArtifactService every other artifact-reading CLI verb
    // opens (e.g. `runProject` above) so a DB-backed (.hbcproj-only, spec 16
    // §2.4) artifact works here too — `SecretsService`'s legacy direct-disk
    // path (no `artifact` passed) only understands `index/strings.json` +
    // `index/string-uses.jsonl` on disk and throws ENOENT against a
    // DB-backed project (docs/BUGS.md `SecretsService` row). Fall back to
    // the legacy path only for the narrow index-only fixtures that have
    // neither a `manifest.json` nor a `.hbcproj` — `ArtifactService` cannot
    // open those at all (module header, src/secrets/service.ts).
    let artifact: ArtifactService | undefined;
    try {
      artifact = new ArtifactService(artifactDir);
    } catch {
      artifact = undefined;
    }
    svc = new SecretsService(artifact !== undefined ? { artifactDir, artifact } : { artifactDir });
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const positional = argv.slice(1).filter((a) => !a.startsWith("--"));

  try {
    if (verb === "scan") {
      const summary = svc.scan({ force });
      if (json) process.stdout.write(JSON.stringify(summary) + "\n");
      else {
        process.stdout.write(
          `secrets scan: ${summary.new} new, ${summary.cached} cached, ${summary.skippedRefuted} refuted-skipped, ` +
            `${summary.total} strings scanned (${summary.wallTimeMs}ms)\n`,
        );
      }
    } else if (verb === "report") {
      const lines = svc.report();
      if (json) process.stdout.write(JSON.stringify({ lines }) + "\n");
      else for (const l of lines) process.stdout.write(`${l}\n`);
    } else if (verb === "list") {
      const category = flagValue(argv, "--category");
      const tier = flagValue(argv, "--tier");
      const rows = svc.list({ ...(category !== undefined ? { category } : {}), ...(tier !== undefined ? { tier: tier as SecretTier } : {}) });
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        for (const r of rows) {
          const patternId = r.ctx.patternId ?? "";
          const uses = r.evidence.filter((e) => e.role === "use-site").length;
          process.stdout.write(`#${r.id} ${r.ctx.tier ?? "-"} ${r.severity} ${r.target} uses:${uses} ${patternId}\n`);
        }
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else if (verb === "show") {
      const id = positional[0];
      if (id === undefined) fail(ErrorCode.E_USAGE, "secrets show <finding-id> --artifact <dir>", 2, json);
      const row = svc.list().find((r) => r.id === id);
      if (row === undefined) fail(ErrorCode.E_USAGE, `secrets show: no such finding ${id}`, 2, json);
      if (json) process.stdout.write(JSON.stringify(row) + "\n");
      else {
        process.stdout.write(`finding#${row!.id} ${row!.ctx.tier ?? "-"} ${row!.severity} ${row!.status} ${row!.target}\n`);
        for (const e of row!.evidence) {
          const span = e.span !== undefined ? ` span=[${e.span[0]},${e.span[1]}]` : "";
          process.stdout.write(`evidence ${e.ref} [${e.role}]${span}${e.note !== undefined ? ` ${e.note}` : ""}\n`);
        }
      }
    } else if (verb === "hosts") {
      const rows = svc.hosts();
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        const shown = argv.includes("--all") ? rows : rows.slice(0, 50);
        for (const r of shown) process.stdout.write(`${r.host}  paths:${r.paths}  fns:${r.fns}\n`);
        if (shown.length < rows.length) process.stdout.write(`… ${rows.length - shown.length} more (--all)\n`);
        if (rows.length === 0) process.stdout.write(`no rows: no http(s):// or ws(s):// URL literals in this artifact's string table\n`);
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else if (verb === "paths") {
      const host = positional[0];
      if (host === undefined) fail(ErrorCode.E_USAGE, "secrets paths <host> --artifact <dir>", 2, json);
      const rows = svc.paths(host as string);
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        const shown = argv.includes("--all") ? rows : rows.slice(0, 50);
        for (const r of shown) process.stdout.write(`${r.path}  fn:${r.fn >= 0 ? r.fn : "-"}\n`);
        if (shown.length < rows.length) process.stdout.write(`… ${rows.length - shown.length} more (--all)\n`);
        if (rows.length === 0) process.stdout.write(`no rows: no URL literal with host ${String(host)} (see hbc2js secrets hosts)\n`);
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else {
      fail(ErrorCode.E_USAGE, "secrets <scan [--force]|report|list [--category c] [--tier t]|show <id>|hosts|paths <host>> --artifact <dir> …", 2, json);
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

async function runRender(argv: readonly string[]): Promise<void> {
  const hbc = flagValue(argv, "--hbc") ?? argv.find((a) => !a.startsWith("-") && a.endsWith(".hbc"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, "render --hbc <input.hbc> [--fn N] [--store <path>] [--out <file>]", 2, false);
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  const store = OverlayStore.load(storePath, hbc);
  const svc = new NameService(await buildAnalysis(hbc), store);
  const fnStr = flagValue(argv, "--fn");
  const out = svc.render(fnStr !== undefined ? { fn: Number(fnStr) } : {});
  for (const c of out.collisions) {
    process.stderr.write(`hbc2js render: collision in fn ${c.id.fn}: wanted "${c.wanted}", emitted "${c.rendered}"\n`);
    store.flagCollision(c.id, c.rendered);
  }
  if (out.collisions.length > 0) store.save(storePath);
  const outPath = flagValue(argv, "--out");
  if (outPath !== undefined) writeFileSync(outPath, out.code);
  else process.stdout.write(out.code);
  process.exit(0);
}

interface RenderModulesArgs {
  readonly hbc: string;
  readonly outDir: string;
  readonly tier: ReadableTier;
  readonly namesPath?: string;
  readonly only: "components" | "src" | "single";
  readonly moduleId?: number;
  readonly limit?: number;
  readonly overwrite: boolean;
}

async function runRenderModulesCore(args: RenderModulesArgs): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.hbc);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.hbc}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  const moduleName = basename(args.hbc);
  const jsxTier = args.tier === "jsx";
  const passesOpt = jsxTier ? { optIn: ["jsx-recover"] } : {};

  // ONE parse + ONE analysis for the whole batch: `splitProject` builds both
  // and exposes them (`SplitResult.module`/`.analysis`) precisely so a
  // caller doing more work against the same bytes never repeats them
  // (src/split/index.ts's own comment on that field; docs/BUGS.md
  // 2026-09-03 "index build 51.4% of decompile" was ~78% this exact gap).
  const splitResult = splitProject(bytes, { moduleName, ...(jsxTier ? { passes: passesOpt, jsx: true } : {}) });
  writeSplitResult(splitResult, args.outDir);
  writeArtifact({ bytes, splitResult, outDir: args.outDir, passes: passesOpt, strictEnv: false, form: "flat", overwrite: args.overwrite });
  const modulesIndex = JSON.parse(readFileSync(join(args.outDir, "index", "modules.json"), "utf8")) as ModulesIndex;

  let selectedIds: number[];
  if (args.only === "single") {
    if (args.moduleId === undefined) fail(ErrorCode.E_USAGE, "render-module requires --module N", 2, false);
    selectedIds = [args.moduleId];
  } else if (args.only === "components") {
    selectedIds = modulesIndex.modules.filter((m) => m.rendersJsx).map((m) => m.id);
  } else {
    // --only src: `computeSrcScope` runs its OWN splitProject+deps+segregate
    // call to classify modules (a second, separate parse -- it needs the
    // dependency classifier this batch does not otherwise build) but that
    // cost is paid ONCE for the whole selection step, never inside the
    // per-module render loop below.
    const scope = await computeSrcScope(args.hbc, bytes, { moduleName });
    const srcModuleIds = new Set<number>();
    for (const [fnStr, modId] of Object.entries(modulesIndex.fnOwnership)) {
      if (scope.srcFns.has(Number(fnStr))) srcModuleIds.add(modId);
    }
    selectedIds = modulesIndex.modules.filter((m) => srcModuleIds.has(m.id)).map((m) => m.id);
  }
  if (args.limit !== undefined) selectedIds = selectedIds.slice(0, args.limit);

  const store = args.namesPath !== undefined ? OverlayStore.load(args.namesPath, args.hbc) : undefined;
  const modulesJsonPath = join(args.outDir, "MODULES.json");
  const modulesJson = JSON.parse(readFileSync(modulesJsonPath, "utf8")) as {
    modules: { id: number; file: string; [k: string]: unknown }[];
    [k: string]: unknown;
  };
  const fileById = new Map(modulesJson.modules.map((m) => [m.id, m.file]));

  mkdirSync(join(args.outDir, "readable"), { recursive: true });
  let rendered = 0;
  let stubbed = 0;
  const readableByModuleId = new Map<number, string>();
  for (const id of selectedIds) {
    const entry = modulesIndex.modules.find((m) => m.id === id);
    if (entry === undefined || entry.factoryFn === null) continue;
    const out = renderModuleReadable(splitResult.analysis, entry.factoryFn, id, {
      tier: args.tier,
      passes: passesOpt,
      strictEnv: false,
      moduleName,
      ...(store !== undefined ? { store } : {}),
      dependencyAnnotations: { deps: entry.deps.map((d) => d.id) },
    });
    const relPath = `readable/${basename(fileById.get(id) ?? `module_${id}.js`)}`;
    writeFileSync(join(args.outDir, relPath), out.code);
    readableByModuleId.set(id, relPath);
    rendered += 1;
    stubbed += out.decompileDiagnostics;
  }

  modulesJson.modules = modulesJson.modules.map((m) => ({ ...m, readable: readableByModuleId.get(m.id) ?? null }));
  writeFileSync(modulesJsonPath, JSON.stringify(modulesJson, null, 2) + "\n");

  const selectionLabel = args.only === "single" ? `module ${String(args.moduleId)}` : `--only ${args.only}`;
  process.stdout.write(`hbc2js: rendered ${String(rendered)}/${String(modulesIndex.modules.length)} module(s) (${selectionLabel}, tier ${args.tier}) to ${join(args.outDir, "readable")}\n`);
  if (stubbed > 0) {
    process.stderr.write(`hbc2js: ${String(stubbed)} function(s) across the rendered modules could not be decompiled and were stubbed; see W_FUNCTION_STUBBED diagnostics.\n`);
  }
  process.exit(0);
}

function parseTierFlag(argv: readonly string[], usage: string): ReadableTier {
  const tier = flagValue(argv, "--tier") ?? "passes";
  if (tier !== "passes" && tier !== "jsx") fail(ErrorCode.E_USAGE, `${usage}: --tier must be "passes" or "jsx", got ${tier}`, 2, false);
  return tier;
}

async function runRenderModuleCmd(argv: readonly string[]): Promise<void> {
  const usage = "render-module <input.hbc> --module N [--tier passes|jsx] [--names <overlay>] [--out <dir>] [--overwrite]";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: hbc2js ${usage}\n`);
    process.exit(0);
  }
  const hbc = argv.find((a) => !a.startsWith("-"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, usage, 2, false);
  const moduleStr = flagValue(argv, "--module");
  if (moduleStr === undefined || !Number.isInteger(Number(moduleStr))) fail(ErrorCode.E_USAGE, `${usage} (--module N required)`, 2, false);
  const namesPath = flagValue(argv, "--names");
  await runRenderModulesCore({
    hbc,
    outDir: flagValue(argv, "--out") ?? mkdtempSync(join(tmpdir(), "hbc2js-render-module-")),
    tier: parseTierFlag(argv, "render-module"),
    only: "single",
    moduleId: Number(moduleStr),
    overwrite: argv.includes("--overwrite"),
    ...(namesPath !== undefined ? { namesPath } : {}),
  });
}

async function runRenderModulesCmd(argv: readonly string[]): Promise<void> {
  const usage = "render-modules <input.hbc> --only components|src [--limit N] [--tier passes|jsx] [--names <overlay>] [--out <dir>] [--overwrite]";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: hbc2js ${usage}\n`);
    process.exit(0);
  }
  const hbc = argv.find((a) => !a.startsWith("-"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, usage, 2, false);
  const only = flagValue(argv, "--only") ?? "components";
  if (only !== "components" && only !== "src") fail(ErrorCode.E_USAGE, `${usage} (--only must be "components" or "src", got ${only})`, 2, false);
  const limitStr = flagValue(argv, "--limit");
  const namesPath = flagValue(argv, "--names");
  await runRenderModulesCore({
    hbc,
    outDir: flagValue(argv, "--out") ?? mkdtempSync(join(tmpdir(), "hbc2js-render-modules-")),
    tier: parseTierFlag(argv, "render-modules"),
    only,
    overwrite: argv.includes("--overwrite"),
    ...(limitStr !== undefined ? { limit: Number(limitStr) } : {}),
    ...(namesPath !== undefined ? { namesPath } : {}),
  });
}

function runSetupVm(argv: readonly string[]): number {
  const SETUP_USAGE = `hbc2js setup-vm [84|94|96|98|99|all]

Fetch a prebuilt Hermes VM (and hermesc) with a pinned 'npm pack' of the same
packages tools/get-hermesc.sh uses (npm verifies the tarball integrity). Needed
by 'equiv --boot'. Installs to ${userVmDir()} (override: XDG_CACHE_HOME).
Explicit only: hbc2js never downloads anything on its own. Default version: 96.
A prebuilt VM exists only for v84 and v96 (v96: facebook/hermes v0.13.0 release,
sha256-pinned, macOS and Linux x64); for 94/98/99 it installs hermesc and says
so. 'equiv --boot' runs source mode under any VM, so v96 serves every app.
Same-version VMs for the others: tools/build-hermes-vm.sh <version>.
`;
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(SETUP_USAGE);
    return 0;
  }
  const version = argv.find((a) => !a.startsWith("-")) ?? "96";
  if (!["84", "94", "96", "98", "99", "all"].includes(version)) {
    process.stderr.write(`hbc2js setup-vm: unknown version ${version}\n${SETUP_USAGE}`);
    return 2;
  }
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "get-hermesc.sh");
  if (!existsSync(script)) {
    process.stderr.write(`hbc2js setup-vm: ${script} is missing from this install\n`);
    return 3;
  }
  const r = spawnSync("bash", [script, version], { stdio: "inherit", env: { ...process.env, HERMESC_OUT_DIR: userVmDir() } });
  return r.status ?? 3;
}

/** Subcommands whose own `--help` `help <command>` forwards to. */
const HELP_COMMANDS: readonly string[] = [
  "export", "setup-vm", "equiv", "decompile", "disasm", "modules", "query", "project", "secrets", "segregate",
  "check-bundle", "privacy-report", "sizediff", "seams", "trace-prop", "screens", "actions", "init", "mcp-server", "deps", "gate", "sweep",
  "hbcproj", "name", "readability", "render", "render-module", "render-modules", "device", "ui-server",
];

/** Per-command `--help` text (haiku-exp round 1, F7): one table, read by the
 *  dispatcher in main() for `hbc2js <cmd> --help` and by `hbc2js help <cmd>`.
 *  Commands not listed here print their own parser's help. */
export const COMMAND_HELP: Readonly<Record<string, string>> = {
  decompile: `Usage: hbc2js decompile <in.hbc> [out.js] [options]     (also: hbc2js <in.hbc> [out.js])
Decompile a whole bundle (or one function) to runnable JavaScript (specs 03-05).

  [out.js] | --out <file> | -o <file>   write here instead of stdout
  --fn N                    scoped decompile of ONE function (and its nested closures); fast on any bundle
  --json (--fn N | --module M)   one function/module as a hbc2js-machine/1 reply
  --lenient-env             don't refuse (E_ENV_UNRESOLVED) when an environment access can't be resolved
                            statically; emit a loud __hbc_unresolved_env(...) marker per site instead.
                            Real app bundles usually need this for a whole-bundle decompile.
  --split <outdir>          per-module project tree + artifact (manifest.json, index/*) instead of one file;
                            this is what query/secrets --artifact read
  --progress                progress lines on stderr every ~10 s (default only when stderr is a TTY)
  --no-lock                 don't queue on the heavy-run slot (~/.cache/hbc2js/heavy-<n>.lock)
  --jsx | --passes=none | --no-pass <name> | --no-verify | --no-node-check | --stats   (see hbc2js --help)

Large bundles: hbc2js sizes its own heap (re-runs itself with --max-old-space-size, capped at 75% of RAM)
and whole-bundle runs take one machine-wide slot (HBC2JS_HEAVY_SLOTS, default 1) so parallel runs queue.`,
  init: `Usage: hbc2js init <bundle.hbc> [--out <dir>] [--progress] [--no-lock] [--lenient-env]
Decompile the whole bundle into <dir>/src (default <bundle>-project) and create <dir>/project.hbcproj,
the queryable project database (docs/specs/16-project-db.md). Then:
  hbc2js query <verb> --artifact <dir> ...      hbc2js secrets <verb> --artifact <dir> ...
init always renders leniently (unresolved environment accesses become __hbc_unresolved_env markers);
--lenient-env is accepted for symmetry with decompile. Heap and heavy-slot handling as for decompile.
Refuses to overwrite an existing project.hbcproj.`,
  "privacy-report": `Usage: hbc2js privacy-report <app.apk|bundle.hbc> [--json] [--out report.md] [--all] [--no-deps]
Privacy / tracking check without a decompile (seconds to a minute on a real app; no network):
network endpoints grouped by host (with function and Metro module ids, and the npm package that owns
the module), SDKs (crash reporting, analytics, ads, attribution, A/B, push) with evidence, device
identifier APIs, identifier-near-endpoint flows, manifest permissions (APK input), and the exact
'decompile --fn N' commands that would settle intent. Every item carries its evidence and confidence.
  --json      the full machine-readable report (schema hbc2js.privacy-report/1)
  --out FILE  write the report to FILE instead of stdout
  --all       also list string-only URLs, documentation links and unreferenced identifier names
  --no-deps   skip npm package identification (faster; module owners not shown)
Recipe: docs/RECIPES.md section 1.`,
  "find-string": `Usage: hbc2js find-string <in.hbc> <regex> [--json] [-i] [--limit N]
String-table entries matching <regex>, each with the function ids whose bytecode loads it and their
Metro module ids. Decode-only, no decompile: seconds on a real app. Then read a function with
  hbc2js decompile <in.hbc> --fn N        (or --module M --json for a whole module)
Example: hbc2js find-string app.hbc 'https?://' ; hbc2js find-string app.hbc 'advertising|deviceid' -i
A string used only in an object/array literal shows fns=- and literal-in=N (function N builds the
literal; JSON: bufferFns). fns=- alone is a data-only reference (e.g. a string switch table).
For a whole privacy/tracking overview in one command: hbc2js privacy-report app.apk`,
  info: `Usage: hbc2js --info <in.hbc> [--json] [--verify] [--layout=<A..E>] [--opcode-table=<id>]
       hbc2js info <in.hbc> [--json] ...
Header/layout/section info (version, function and string counts); no decompile, instant on any bundle.`,
  equiv: `Usage:
  hbc2js equiv <a.js> <b.js> [--json]                 execution-trace equivalence of two JS files (spec 06)
  hbc2js equiv --hbc <a.hbc> <b.js> [--json]          Hermes VM (bytecode) vs decompiled JS
  hbc2js equiv normalise <a.hbc> <b.hbc> [--json]     normalised-disassembly diff (D3)
  hbc2js equiv --boot <original> <export-dir|b> [--phase register|run] [--horizon-ms N]
               [--export-exec source|bytecode] [--first-native N] [--seed N] [--vm <path>] [--json] [--progress]
                                                      whole-bundle boot-trace oracle (spec 31); needs hbc2js setup-vm`,
  hbcproj: "Usage: hbc2js hbcproj <export|rebuild|verify|status|diff|adopt|restore|install-hooks> [flags]\n(docs/specs/18-project-storage-integrity.md)",
  name: "Usage: hbc2js name <set|get|revert|search|list|context|llm-fill> (--store <path> | --hbc <input.hbc>) [flags]\nDesign-D naming overlay (docs/RENAME.md)",
  query: `Usage: hbc2js query <verb> --artifact <dir> [--hbc <input.hbc>] [--json] [--all]
<dir> is the directory \`hbc2js init <bundle> --out <dir>\` wrote (or a decompile --split / export output). Verbs:
  fn <N>                          summary of function N (module, name, size, calls)
  who-calls <N> | calls-from <N>  call graph edges
  who-calls-by-name --name <s> | <N>
  string <sid>                    one string-table entry
  string-uses <sid> [--fn N]      functions that use string <sid>
  string-grep <text>              strings containing <text>, with the functions that use them
  global-uses <name>              uses of a global (e.g. fetch, XMLHttpRequest)
  object-tables [--key k] [--value v]   template-injections
  native [--fn N] | native modules|module <x>|seams|manifest|resources
  module <M>                      one Metro module
  source <N>                      decompiled source of function N`,
  project: "Usage: hbc2js project <verb> --artifact <dir> …\nThe project store: tags/comments/bookmarks/findings (docs/specs/11-project-store.md)",
  secrets: `Usage: hbc2js secrets <verb> --artifact <dir> [--json]
String-secrets indexer (docs/specs/12-string-secrets.md). <dir> is the directory
\`hbc2js init <bundle> --out <dir>\` wrote (or a decompile --split / export output). Run scan first.
  scan [--force]                  scan the string table (keys, tokens, URLs, hosts) into findings
  report                          summary by category and tier
  list [--category c] [--tier t]  findings
  show <id>                       one finding with its evidence (which functions use it)
  hosts                           every host seen in URL strings, with path and function counts
  paths <host>                    the URL paths seen for one host`,
  gate: "Usage: hbc2js gate [options]\nRun the gate tier (spec 06 section 7)",
  sweep: "Usage: hbc2js sweep [options]\nRun the sweep tier (spec 06 section 7)",
  modules: "Usage: hbc2js modules <in.hbc> [--json] [--offset N] [--limit N]",
  render: "Usage: hbc2js render --hbc <input.hbc> [--fn N] [--store <path>] [--out <file>]",
};

/** Whole-bundle commands: queue on a heavy slot (src/util/heavy-lock.ts, F6),
 *  then re-run with a bigger heap when the bundle needs one (F2), else run
 *  here. Bundles under HBC2JS_HEAVY_MIN_BYTES (default 8 MB, about 2.4 GB of heap) skip the queue. */
function heavyEntry(cmd: string, argv: readonly string[], input: string | undefined, bytesPerByte: number, runHere: () => void, onChildExit: (code: number) => void): void {
  let size = 0;
  try {
    if (input !== undefined) size = statSync(input).size;
  } catch {
    /* the command reports the missing input */
  }
  const minBytes = Number(process.env.HBC2JS_HEAVY_MIN_BYTES ?? 8 * 2 ** 20);
  const slot = input !== undefined && !argv.includes("--no-lock") && size >= minBytes ? acquireHeavySlot({ label: `hbc2js ${cmd} ${input}` }) : null;
  const reexec = maybeReexecForHeap(input, bytesPerByte);
  if (reexec === null) {
    runHere();
    return;
  }
  void reexec.then((code) => {
    slot?.release();
    if (code >= 128) {
      process.stderr.write(
        `hbc2js ${cmd}: the re-run with a larger heap died (exit ${code}${code === 134 ? ", most likely out of memory" : ""}); nothing complete was written. ` +
          `Free memory (or raise the cap with an explicit node --max-old-space-size=<MB>) and run again.\n`,
      );
    }
    onChildExit(code);
  });
}

function runHelpCmd(argv: readonly string[]): number {
  const topic = argv.find((a) => !a.startsWith("-"));
  if (topic === "skill") {
    const skill = join(dirname(fileURLToPath(import.meta.url)), "..", ".claude", "skills", "hbc2js", "SKILL.md");
    process.stdout.write(`${readFileSync(skill, "utf8").trim()}\n`);
    return 0;
  }
  // `help <command>`: the same text as "<command> --help" (one source of truth).
  if (topic !== undefined && !isHelpTopic(topic) && Object.hasOwn(COMMAND_HELP, topic)) {
    process.stdout.write(`${COMMAND_HELP[topic]}\n`);
    return 0;
  }
  if (topic !== undefined && !isHelpTopic(topic) && HELP_COMMANDS.includes(topic)) {
    const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1] as string, topic, "--help"], { stdio: "inherit" });
    return r.status ?? 3;
  }
  try {
    process.stdout.write(`${loadHelpTopic(topic)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof HelpTopicError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

/** `decompile` / the bare `hbc2js <in.hbc>` form: a whole-bundle text run
 *  queues on the heavy slot and sizes its heap; --fn/--json/--help run here. */
function decompileEntry(argv: readonly string[]): void {
  const a = parseDecompileArgs(argv);
  const whole = !a.help && !a.json && a.scopedFn === undefined && a.input !== undefined;
  heavyEntry("decompile", argv, whole ? a.input : undefined, DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, () => runDecompile(argv), (code) => process.exit(code));
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv[0] === "help") {
    process.exitCode = runHelpCmd(argv.slice(1));
    return;
  }
  if (argv.length >= 2 && argv[1] === "-h") argv[1] = "--help";
  // `hbc2js <cmd> [...] --help`: that command's usage, options and verbs.
  // `hbcproj <sub> --help` is handled by hbcproj's own per-subcommand help, so only intercept `hbcproj --help`.
  const ownSubHelp = argv[0] === "hbcproj" && argv[1] !== undefined && !argv[1].startsWith("-");
  if (!ownSubHelp && argv[0] !== undefined && Object.hasOwn(COMMAND_HELP, argv[0]) && argv.slice(1).some((a) => a === "--help" || a === "-h")) {
    process.stdout.write(`${COMMAND_HELP[argv[0]]}\n`);
    return;
  }
  // tool-ux-r4 F1: the full list was ~32 KB; --help is the short start-here text.
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(shortUsage());
    return;
  }
  if (argv[0] === "--help-all") {
    process.stdout.write(USAGE);
    return;
  }
  if (argv[0] === "info") argv[0] = "--info";
  if (argv[0] === "setup-vm") {
    process.exitCode = runSetupVm(argv.slice(1));
    return;
  }
  if (argv[0] === "find-string") {
    process.exitCode = runFindString(argv.slice(1));
    return;
  }
  if (argv[0] === "privacy-report") {
    void runPrivacyReportCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "modules") {
    process.exitCode = runModules(argv.slice(1));
    return;
  }
  if (argv[0] === "decompile") {
    decompileEntry(argv.slice(1));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "rewrite") {
    void runReadabilityRewrite(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "review") {
    void runReadabilityReview(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "agent") {
    void runReadabilityAgentCmd(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "name" && argv[1] === "llm-fill") {
    void runNameLlmFill(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "name") {
    // Every branch of `runNameOverlay` ends in `process.exit`, so the
    // promise is the only thing keeping the loop alive (same shape as
    // `readability rewrite` above).
    void runNameOverlay(argv.slice(1));
    return;
  }
  if (argv[0] === "render") {
    void runRender(argv.slice(1));
    return;
  }
  if (argv[0] === "render-module") {
    void runRenderModuleCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "render-modules") {
    void runRenderModulesCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "query") {
    runQuery(argv.slice(1));
    return;
  }
  if (argv[0] === "project") {
    runProject(argv.slice(1));
    return;
  }
  if (argv[0] === "secrets") {
    runSecrets(argv.slice(1));
    return;
  }
  if (argv[0] === "segregate") {
    process.exitCode = runSegregateCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "export") {
    // Large bundles: re-run once with a heap sized from the bundle
    // (src/util/heap-reexec.ts) instead of OOMing at Node's default.
    const ex = parseExportArgs(argv.slice(1));
    const setCode = (code: number): void => {
      process.exitCode = code;
    };
    heavyEntry("export", argv, ex.help ? undefined : ex.input, 250, () => void runExportCmd(argv.slice(1)).then(setCode), setCode);
    return;
  }
  if (argv[0] === "check-bundle") {
    void runCheckBundleCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "sizediff") {
    void runSizeDiffCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "seams") {
    void runSeamsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "trace-prop") {
    void runTracePropCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "screens") {
    void runScreensCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "actions") {
    void runActionsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "device") {
    const { exitCode, stdout, stderr } = runDeviceMain(argv.slice(1));
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    process.exitCode = exitCode;
    return;
  }
  if (argv[0] === "init") {
    const rest = argv.slice(1);
    heavyEntry("init", rest, initInput(rest), DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, () => {
      process.exitCode = runInit(rest);
    }, (code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "hbcproj") {
    process.exitCode = runHbcproj(argv.slice(1));
    return;
  }
  if (argv[0] === "ui-server") {
    void runUiServer(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "mcp-server") {
    process.exitCode = runMcpServer(argv.slice(1));
    return;
  }
  if (argv[0] === "disasm") {
    runDisasm(argv.slice(1));
    return;
  }
  if (argv[0] === "equiv") {
    // `equiv --boot` decompiles the whole original like export does: same
    // automatic heap re-run, sized for the boot harness (src/util/heap-reexec.ts).
    const ea = parseEquivArgs(argv.slice(1));
    heavyEntry("equiv --boot", argv, ea.boot && !ea.help ? ea.positional[0] : undefined, BOOT_HEAP_BYTES_PER_BUNDLE_BYTE, () => void runEquiv(argv.slice(1)).then((code) => process.exit(code)), (code) => process.exit(code));
    return;
  }
  if (argv[0] === "gate" || argv[0] === "sweep") {
    void runTierCmd(argv[0], argv.slice(1)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "deps") {
    // `process.exitCode`, not `process.exit()`: a piped stdout is async in
    // Node, and exiting early truncates `--json` output at the 64 KB pipe
    // buffer (docs/BUGS.md; regression test in tests/gate/cli/deps.test.ts).
    void runDepsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  // `hbc2js <input.hbc> [out.js]` is the default command; `--info` and the other
  // subcommands keep their existing behaviour (additive, per this milestone's
  // task boundary).
  if (argv.includes("--list-passes")) {
    process.stdout.write(`${describePasses()}\n`);
    return;
  }
  const first = argv[0];
  if (first !== undefined && !first.startsWith("-") && argv.every((a) => a !== "--info")) {
    decompileEntry(argv);
    return;
  }
  const args = parseArgs(argv);

  if (args.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (args.version) {
    if (args.json) {
      process.stdout.write(JSON.stringify(args.evidence ? versionEvidence(versionReply()) : versionReply()) + "\n");
      process.exit(0);
    }
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  if (args.info === undefined) {
    fail(ErrorCode.E_USAGE, "no input file given (try --help)", 2, args.json);
  }

  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.info);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.info}: ${e instanceof Error ? e.message : String(e)}`, 2, args.json);
  }

  try {
    const module = parseHbc(bytes, {
      ...(args.layout !== undefined ? { layout: args.layout } : {}),
      ...(args.opcodeTable !== undefined ? { opcodeTable: args.opcodeTable } : {}),
      verifyFooter: args.verify,
    });
    if (args.json) {
      const infoReply: Record<string, unknown> = {
            schema: MACHINE_SCHEMA,
            kind: "info",
            ok: true,
            hbc2js: VERSION,
            input: inputDigest(bytes),
            warnings: warningsOf(module.diagnostics),
            version: module.header.version,
            layoutClass: module.layout.layoutClass,
            opcodeTable: module.layout.opcodeTable ?? null,
            probe: module.layout.probe,
            functionCount: module.functions.length,
            stringCount: module.strings.count,
            sections: module.sections.all,
            diagnostics: module.diagnostics,
          };
      process.stdout.write(JSON.stringify(args.evidence ? infoEvidence(infoReply) : infoReply, null, 2) + "\n");
    } else {
      process.stdout.write(`hbc2js --info ${args.info}\n`);
      process.stdout.write(`  version:       ${module.header.version}\n`);
      process.stdout.write(`  layout class:  ${module.layout.layoutClass}\n`);
      process.stdout.write(`  opcode table:  ${module.layout.opcodeTable ?? "(none generated for this version)"}\n`);
      process.stdout.write(`  probe chosen:  ${module.layout.probe.chosen} (decided by: ${module.layout.probe.decidedBy.join(", ") || "version"})\n`);
      process.stdout.write(`  functions:     ${module.functions.length}\n`);
      process.stdout.write(`  strings:       ${module.strings.count}\n`);
      process.stdout.write(`  sections:\n`);
      for (const s of module.sections.all) {
        process.stdout.write(`    ${s.name.padEnd(20)} offset=0x${s.offset.toString(16)} size=${s.size}\n`);
      }
      if (module.diagnostics.length > 0) {
        process.stdout.write(`  diagnostics:\n`);
        for (const d of module.diagnostics) process.stdout.write(`    [${d.severity}] ${d.code}: ${d.message}\n`);
      }
    }
    process.exit(0);
  } catch (e) {
    if (e instanceof Hbc2jsError) {
      fail(e.code, e.message, exitCodeFor(e.code), args.json, { ...e.context });
    }
    fail(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e), 1, args.json);
  }
}

main();

/** tool-ux-r4 F1: the start-here part of USAGE plus the core commands. */
function shortUsage(): string {
  const head = USAGE.slice(0, USAGE.indexOf("\nUsage:\n"));
  return `${head}

Usage:
  hbc2js decompile <in.hbc> --fn N [--grep RE] [--with-prelude]   one function (body only; runtime helpers named, not printed)
  hbc2js decompile <in.hbc> --module M                            one Metro module's factory
  hbc2js find-callers <in.hbc> N                                   who creates / calls fn N (bytecode scan, no init)
  hbc2js find-string <in.hbc> RE   |  hbc2js modules <in.hbc>  |  hbc2js info <in.hbc>
  hbc2js privacy-report <app.apk|in.hbc> [--json] [--progress]
  hbc2js <command> --help          per-command options
  hbc2js help skill                the agent skill (when to use hbc2js, recipes)
  hbc2js --help-all                the full command list
`;
}

function moduleFactoryFn(bytes: Uint8Array, moduleId: number): number | undefined {
  const mod = parseHbc(bytes);
  return scanBundleRegistrations(mod, decodeFunction).find((r) => r.moduleId === moduleId)?.factoryFunctionIndex;
}
