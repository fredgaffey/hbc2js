// cli-heads: download
import { dirname, join } from "node:path";
import { runDeps } from "../../deps/index.ts";
import { userCacheDbDir } from "../../deps/db.ts";
import { enableProgress } from "../../util/progress.ts";

export const DOWNLOAD_USAGE = `Usage: hbc2js download <what>
The one command that fetches files. Every other command works from local files.

  packages <bundle.hbc|app.apk> [--jobs N]
      look up the app's likely npm packages, build their signatures and save
      them under ~/.cache/hbc2js (override: XDG_CACHE_HOME). Later
      'hbc2js deps' runs read them locally. Needs npm. Package names found in
      the app are sent to registry.npmjs.org.
  vm [84|94|96|98|99|all]
      a prebuilt Hermes VM and compiler for 'equiv --boot' (same as setup-vm)
`;

function usageError(message: string): number {
  process.stderr.write(`hbc2js download: ${message}\n${DOWNLOAD_USAGE}`);
  return 2;
}

/** The line that says what went wrong: a builder's own `error` line when there is one. */
export function failureLine(reason: string): string {
  const lines = reason.split("\n");
  return (lines.find((l) => /^error /i.test(l)) ?? lines[0]!).slice(0, 200);
}

async function downloadPackages(argv: readonly string[]): Promise<number> {
  let input: string | undefined;
  let jobs: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--jobs") {
      jobs = Number(argv[++i]);
      if (!Number.isInteger(jobs) || jobs < 1) return usageError("--jobs takes a positive whole number");
    } else if (a.startsWith("-") || input !== undefined) return usageError(`unexpected argument ${a}`);
    else input = a;
  }
  if (input === undefined) return usageError("packages needs a bundle or APK");
  enableProgress("download");
  const cache = dirname(userCacheDbDir());
  try {
    const { confirmResults } = await runDeps(input, {
      out: join(cache, "download"),
      scratchDir: join(cache, "download", "scratch"),
      confirm: true,
      confirmCache: true,
      offline: false,
      ...(jobs !== undefined ? { confirmJobs: jobs } : {}),
      onProgress: (message) => process.stderr.write(`hbc2js download: ${message}\n`),
    });
    const saved = confirmResults.filter((r) => r.ok);
    process.stdout.write(`saved ${String(saved.length)} of ${String(confirmResults.length)} candidate package(s) to ${userCacheDbDir()}\n`);
    for (const r of confirmResults) {
      const name = `${r.candidate.package}${r.candidate.version !== null ? `@${r.candidate.version}` : ""}`;
      process.stdout.write(r.ok ? `  saved    ${name}\n` : `  skipped  ${name}: ${failureLine(r.reason)}\n`);
    }
    const buildFailures = confirmResults.filter((r) => !r.ok && r.score === undefined).length;
    return buildFailures > 0 && buildFailures === confirmResults.length ? 3 : 0;
  } catch (e) {
    process.stderr.write(`hbc2js download: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
}

/** `setupVm` is the `setup-vm` command, passed in by the dispatcher. */
export async function runDownload(argv: readonly string[], setupVm: (argv: readonly string[]) => number): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(DOWNLOAD_USAGE);
    return 0;
  }
  if (argv[0] === "packages") return downloadPackages(argv.slice(1));
  if (argv[0] === "vm") return setupVm(argv.slice(1));
  return usageError(argv[0] === undefined ? "say what to download" : `unknown target ${argv[0]}`);
}
