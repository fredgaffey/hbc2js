// The global `hbc2js --help` text (moved from src/cli.ts; docs/specs/00-project-skeleton.md §6.3).

import { VERSION } from "../version.ts";

export const USAGE = `hbc2js ${VERSION} — Hermes bytecode (HBC) -> JavaScript decompiler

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
  hbc2js equiv --boot <a> <b> [--first-native N] [--seed N] [--epoch <ms|ISO>] [--vm <path>]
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
  --seed <n>                PRNG seed for Math.random and fuzzing (default 0); boot: also native random modules
  --epoch <ms|ISO>          boot: Date.now() at virtual time 0 (default 2026-01-01T00:00:00Z)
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
  "privacy-report": `Usage: hbc2js privacy-report <app.apk|bundle.hbc> [--json] [--out report.md] [--all] [--no-deps] [--progress] [--fresh-deps]
Privacy / tracking check without a decompile (seconds to a minute on a real app; no network):
network endpoints grouped by host (with function and Metro module ids, and the npm package that owns
the module, else "unknown"), SDKs (crash reporting, analytics, ads, attribution, A/B, push) with evidence, device
identifier APIs, identifier-near-endpoint flows, manifest permissions (APK input), and the exact
'decompile --fn N' commands that would settle intent. Every item carries its evidence and confidence.
  --json      the full machine-readable report (schema hbc2js.privacy-report/1)
  --out FILE  write the report to FILE instead of stdout
  --all       also list string-only URLs, documentation links and unreferenced identifier names
              (templated hosts such as {region}.x.com are never listed)
  --no-deps   skip npm package identification (faster; module owners not shown)
  --progress  per-stage lines on stderr (the deps step is the slow one; its result is cached per bundle hash)
  --fresh-deps  ignore the cached deps result (~/.cache/hbc2js/privacy-deps)
Identifier hits show owner and confidence; section 3 lists the SDK signatures tested with no match. Identifiers are ranked; library method tables are collapsed.
SDK pointers go to the init call site (first caller, as find-callers).
The report opens with a Caveat: Java/Kotlin (dex) and native code are not analysed.
Recipe: docs/RECIPES.md section 1.`,
  cache: `Usage: hbc2js cache info|clear [--json]
The per-bundle index cache: find-string, privacy-report and decompile --fn store their whole-bundle
decode pass (string uses, function->module map, closure families) under
~/.cache/hbc2js/index/<bundle sha256>/ ($HBC2JS_CACHE_DIR overrides) so later runs on the same bundle
skip it. Results are identical with or without it. Bundles under 1 MB are not cached.
  info    list cached bundles, sizes, last use      clear   delete the whole cache
Off for one run: --no-cache (any command) or HBC2JS_NO_CACHE=1. Size cap: HBC2JS_CACHE_MAX_MB
(default 2048), least recently used bundles evicted first.`,
  "find-callers": `Usage: hbc2js find-callers <in.hbc> N [--json]
Who creates, binds and calls function N, from a decode-only bytecode scan (no init, no decompile;
seconds). Scope: N's creator(s), everything they create, and every function N's Metro module owns.
Lists: the creation site; bindings (env slot / property name); references in scope, each one of
  call (N is the callee), passed (an argument to a call: a callback), ref (loaded only),
  by-name (a .name read of a property N was stored under; the object is not verified);
and reads of that property name outside the scope as unverified leads (first 50).
Register tracking is linear (no control flow): treat each line as a lead and read it with
  hbc2js decompile <in.hbc> --fn <caller> --grep <name>
Recipe: docs/RECIPES.md (find-callers).`,
  "find-string": `Usage: hbc2js find-string <in.hbc> <regex> [--json] [-i] [--limit N] [--full] [--all] [--no-cache]
String-table entries matching <regex>, each with the function ids that use it and their Metro module
ids. Decode-only, no decompile; the decode of a bundle of 1 MB or more is cached per bundle hash
(hbc2js cache info), so the 2nd+ search of a bundle takes seconds. --no-cache skips it.
<regex> is a JavaScript RegExp (ECMAScript syntax, as new RegExp(<regex>)): unanchored, no /slashes/,
-i for case-insensitive; quote it for the shell and escape dots: \\. or [.]
Example: hbc2js find-string app.hbc 'https?://[^/]*example\\.com' ; hbc2js find-string app.hbc 'advertising|deviceid' -i
Output, one line per string:  s<id>  <string>  fns=<ids>  modules=<ids>  use=<kinds>  <tag>
  <string>  whole if <=120 chars, else @<offset>/<length> …"<120-char window around the match>"… (--full: whole)
  use=      code (an instruction loads it), array (array-literal element), key / value (object-literal
            property name / value; fns = the function that builds the literal); use=none (no function or
            literal names it: a string switch table, or unused) -> fns=-
  <tag>     code-used | string-only (nothing uses it) | link-or-doc (a URL inside prose: doc/error links)
Strings over 4096 chars (embedded scripts, minified libraries) are collapsed into one stderr line; --all lists them.
These are string-table hits, not proof of a call. Next step: read a function with
  hbc2js decompile <in.hbc> --fn N        (or --module M --json for a whole module)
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

/** tool-ux-r4 F1: the start-here part of USAGE plus the core commands. */
export function shortUsage(): string {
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
