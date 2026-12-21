# Recipes: the fastest command sequence per task

**Don't start with a whole-bundle decompile.** The fast path, seconds per step
on a real app:
```sh
hbc2js info "$B"                                   # HBC version, function + string counts
hbc2js find-string "$B" 'https?://' --json         # matching strings -> function ids + Metro module ids
hbc2js decompile "$B" --fn N                       # just that function (and its closures), as JS
hbc2js decompile "$B" --module M --json            # or one whole Metro module
```

Each recipe starts from an APK (or IPA) and uses the cheapest hbc2js command
that answers the question. A whole-bundle decompile of a real app (30 MB,
70k functions) takes about 10 minutes and 8+ GB of heap; most questions don't need
one. Commands below assume `hbc2js` is on PATH; from a checkout put `<checkout>/bin`
on PATH (`bin/hbc2js` runs the sources) or run `npm link`. Don't store the command in a
shell variable (`H="node cli.js"; $H ...` breaks in zsh, which does not word-split).

**Reading find-string output.** One line per string: `s<id> <string> fns= modules= use= <tag>`.
Long strings print as `@<offset>/<length> …"<window>"…` (`--full` for all of it); `use=` says how
the functions in `fns=` use it (`code`, or `array`/`key`/`value` for a literal they build; `none`
means nothing names it, so `fns=-`); the tag is `code-used`, `string-only` or `link-or-doc` (a URL
inside prose). Strings over 4096 chars are collapsed (`--all`). A hit is a string-table hit, not
proof of a call: read the function (`decompile --fn N`). The decode is cached per bundle hash in the
per-bundle index cache (`hbc2js cache info`), so only the first search of a 30 MB bundle is slow.
`decompile --fn N` sizes its own heap like the whole-bundle commands; `decompile --json -o f`
writes the reply, error replies included, to `f`.

**Get the bundle out.** An APK is a zip:
```sh
unzip -o app.apk assets/index.android.bundle -d app/   # iOS: Payload/*.app/main.jsbundle
hbc2js info app/assets/index.android.bundle            # instant: HBC version, function + string counts
```

**Things that apply to every whole-bundle command** (`decompile` without `--fn`,
`init`, `export`, `equiv --boot`):
- hbc2js sizes its own heap. When the bundle needs more than Node's default it
  re-runs itself with `--max-old-space-size` (capped at 75% of RAM) and prints
  one line saying so, with the equivalent command.
- Only one whole-bundle run goes at a time per machine (`~/.cache/hbc2js/heavy-<n>.lock`).
  Another run prints `waiting for heavy slot...` and starts when the slot frees.
  `HBC2JS_HEAVY_SLOTS=2` allows two; `--no-lock` skips the queue.
- `--progress` prints a progress line to stderr every ~10 s (on by default when
  stderr is a terminal). Agents: pass `--progress` and don't poll with sleep.
- `decompile` refuses with `E_ENV_UNRESOLVED` when a few closure-variable
  accesses can't be resolved statically, which is common in real apps. The error
  prints the exact re-run line with `--lenient-env`. `init`, `--split` and `export`
  are always lenient.

## 1. Privacy / network audit: which hosts and URLs, and which functions use them

**One command first:**
```sh
hbc2js privacy-report app.apk --out report.md     # or a bare bundle; --json for machines
```
It decodes the bytecode (no decompile, no network) and reports: app facts;
network endpoints grouped by host, each URL with the functions that load it
(or build an object literal holding it), its Metro module and the npm package
that owns the module; SDKs (crash reporting, analytics, ads, attribution, A/B,
push) with the evidence behind each; device-identifier APIs, flagging an
identifier and an endpoint in the same function or an identifier query
parameter (`?uniqueId=`); manifest permissions; and the `decompile --fn N`
commands that would settle intent. It says what it searched and what it did
not (Java/native code, runtime-built strings); absence of a finding is not
proof of no tracking. `--all` adds string-only URLs and documentation links;
`--no-deps` skips package identification. Spec: docs/specs/37-privacy-report.md.

The manual steps behind it, for questions the report doesn't answer:

The fast path needs no decompile. `find-string` decodes the bytecode (no
decompile) and lists each matching string-table entry with the functions that
load it and their Metro modules:

```sh
B=app/assets/index.android.bundle
hbc2js find-string "$B" 'https?://' > urls.txt      # s<id>  "<url>"  fns=...  modules=...
# hosts, by how many strings name them
grep -oE '"https?://[^/":]+' urls.txt | sed 's/"//' | sort | uniq -c | sort -rn
# SDK / tracking / identifier APIs
hbc2js find-string "$B" 'getUniqueId|AdvertisingId|getIpAddress|sentry|amplitude|mixpanel|crashlytics' -i
```
A string used only inside an object/array literal (for example a config object
`{dsn: "https://..."}`) is listed with `fns=-` and `literal-in=N`: function N
builds the literal. `fns=-` with no `literal-in` is a data-only reference (no
function loads it, e.g. a string-switch case); to locate it, use an `init`
project (`query string-grep`, below), which reads the decompiled literals.

Then read only the functions that matter, each in seconds:
```sh
hbc2js decompile "$B" --fn 12345              # that function and its nested closures, as JS
hbc2js modules "$B" --json | head             # Metro module ids -> factory function (no decompile)
```
For "is X on by default?" and "is this reachable?", read the decompiled
function that sets the option (for example `--fn` on the function that holds the
`dsn`/`enabled` strings) and its callers.

Plain `strings`/`grep` on the bundle finds the same hosts. What hbc2js adds is the
function id per string, the readable function body, and (with a project) the callers.

**With a project (call graph, findings).** `init` is a whole-bundle decompile
(about 10 minutes on a 30 MB app), so start it in the background and keep
working from the disassembly:
```sh
hbc2js init "$B" --out proj --progress &
# when it is done:
hbc2js secrets scan --artifact proj && hbc2js secrets hosts --artifact proj
hbc2js secrets paths api.example.com --artifact proj
hbc2js query string-grep "https://" --artifact proj
hbc2js query who-calls 12345 --artifact proj
```
`secrets hosts` / `query string-grep` need the `init` (or `--split`) artifact,
which means a full decompile; `find-string` is the decompile-free counterpart.

## 2. Find a feature (a screen, an API call, a setting)

```sh
hbc2js find-string "$B" '^Settings$|/api/v2/profile'   # the string the feature shows or sends -> fns, modules
hbc2js decompile "$B" --fn N                            # read the function
hbc2js query who-calls N --artifact proj                # callers (needs an init project)
```
For navigation structure (screen names per navigator) you need an artifact:
`hbc2js export "$B" --out exp --progress`, then `hbc2js screens --artifact exp` and `hbc2js actions --artifact exp`.

## 3. Modify, rebuild, boot-check

```sh
hbc2js export "$B" --out exp --instrument=modules --substitute none --progress
                                               # a buildable RN project tree (docs/specs/29-export.md);
                                               # both flags are needed for equiv --boot below
# edit exp/src/... then rebuild per exp/README (Metro + hermesc)
hbc2js setup-vm 96                             # once: a prebuilt Hermes VM for the boot oracle
hbc2js equiv --boot "$B" exp --progress        # does the rebuilt app boot the same way as the original?
hbc2js sizediff "$B" rebuilt.hbc               # where the bytecode grew
```
Finding what to edit: `find-string` does not see strings that live only in
object/array literal buffers (typical for colour palettes and theme objects), so
search for a key the code reads (e.g. a style property name) and follow it with
`decompile --fn N`, or grep the exported `exp/src/` tree, which does include them.

For a single-function change without a rebuild:
`hbc2js readability rewrite "$B" --fn N --code new.js` (equivalence-gated).

## 4. Report a bug

Include the smallest reproduction that shows it:
```sh
hbc2js --version
hbc2js info "$B" --json                         # version/layout, no app content
hbc2js decompile "$B" --fn N > fn.js 2> fn.err  # the one function that goes wrong
hbc2js disasm "$B" --function N > fn.dis        # its bytecode
```
Attach `fn.js`, `fn.err`, `fn.dis`, the exact command and exit code, and what you
expected. Don't attach the app bundle unless its licence allows it.

## Reading one function or module (tool-ux-r4)

`hbc2js decompile B --fn N` prints the function body only: the runtime helper
definitions (`__hbc_*`) are named in one comment line, not printed; add
`--with-prelude` for a self-contained file. `--grep RE` prints only the matching
lines as `fn#ID:LINE: text` (exit 1 when nothing matches). `--module M` (text
mode) renders module M's factory function. `hbc2js --help` is the short
start-here text; `hbc2js --help-all` is the full command list.

**Who calls fn N** (find-callers): `hbc2js find-callers B N [--json]` scans the
bytecode (no init, no decompile; seconds) and prints N's creation site, how it is
bound (env slot / property name), and each reference in scope (N's creators,
everything they create, and N's Metro module) as `call`, `passed` (a callback
argument), `ref` or `by-name` (a `.name` read of a property N was stored under).
Reads of that property name elsewhere in the bundle follow as unverified leads.
Register tracking is linear, so read each caller with `decompile --fn <id> --grep`.

**Captured variables** (`_eN_M`): `decompile --fn` adds a `captured values` header
line naming what each captured slot holds when its single store says so: a Metro
import (`module 12`, `module 12 .default`, `(default import)` / `(namespace
import)`), a closure (`fn#44 "name"`) or a string literal. Slots written in more
than one place, or holding anything else, are left out rather than guessed.
