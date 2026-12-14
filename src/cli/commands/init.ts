// cli-heads: init
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Hbc2jsError } from "../../errors.ts";
import { splitProject } from "../../split/index.ts";
import { writeSplitResult } from "../../split/write.ts";
import { buildIndexRows } from "../../artifact/index-rows.ts";
import { openProjectDb } from "../../projdb/db.ts";
import { initProjectDb } from "../../projdb/ix-write.ts";
import { installPreCommitHook } from "../../projdb/hooks.ts";
import { COMMAND_HELP } from "../usage.ts";
import { wantProgress, warnIfHeapTooSmall } from "../shared/heap.ts";
import { enableProgress, progress } from "../../util/progress.ts";
import { exitCodeFor } from "../shared/io.ts";
import { flagValue } from "../shared/args.ts";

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

export function initInput(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out") i++;
    else if (!a.startsWith("-")) return a;
  }
  return undefined;
}

export function runInit(argv: readonly string[]): number {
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
