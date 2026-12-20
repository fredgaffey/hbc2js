// cli-heads: deps
import { parseDepsArgs, type DepsArgs } from "../../deps/cli-args.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { Hbc2jsError } from "../../errors.ts";
import { runDeps } from "../../deps/index.ts";
import { formatReportText, packageJsonDependencies } from "../../deps/report.ts";
import { reconstructNativeProject } from "../../native/reconstruct.ts";
import { ingestNative, openApk } from "../../native/ingest.ts";
import { enableProgress } from "../../util/progress.ts";
import { USAGE } from "../usage.ts";
import { exitCodeFor } from "../shared/io.ts";

// ---------------------------------------------------------------------------
// `hbc2js deps` — docs/DECISIONS.md D17/D17a/D17b.
// ---------------------------------------------------------------------------

/** J7's `--known` path: informed confirm, offline by construction (see
 *  `runInformedDeps`'s doc comment). Text mode prints one line per
 *  candidate plus the precision/recall summary; `--json` prints the raw
 *  `InformedPackageResult[]` plus the summary numbers. */
function formatInformedResultsText(results: readonly import("../../deps/index.ts").InformedPackageResult[]): string {
  const lines: string[] = [];
  const confirmed = results.filter((r) => r.status === "confirmed");
  const refused = results.filter((r) => r.status === "refused");
  const notFound = results.filter((r) => r.status === "not-found");
  lines.push(`hbc2js deps --known: ${results.length} known packages -- confirmed ${confirmed.length}, refused ${refused.length}, not-found ${notFound.length}`);
  for (const r of results) lines.push(`  ${r.status.padEnd(10)} ${r.package}${r.version !== null ? `@${r.version}` : ""}${r.tier !== null ? ` (${r.tier})` : ""}`);
  return lines.join("\n");
}

async function runInformedDepsCmd(args: DepsArgs): Promise<number> {
  const { loadKnownFile } = await import("../../deps/known.ts");
  const { runInformedDeps } = await import("../../deps/index.ts");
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

export async function runDepsCmd(argv: readonly string[]): Promise<number> {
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
