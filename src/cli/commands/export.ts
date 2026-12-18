// cli-heads: export
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { ErrorCode, Hbc2jsError } from "../../errors.ts";
import { exportProject as exportBundleProject, writeExportResult } from "../../export/index.ts";
import { checkpointDirFor } from "../../export/render-checkpoint.ts";
import type { ExportTier } from "../../export/index.ts";
import type { SubstituteMode } from "../../export/substitute.ts";
import type { DepsReport } from "../../deps/report.ts";
import { acquireOutLock } from "../../util/out-lock.ts";
import type { OutLock } from "../../util/out-lock.ts";
import { enableProgress } from "../../util/progress.ts";
import { exitCodeFor } from "../shared/io.ts";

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
Each module's render is saved as it finishes under <dir>.hbc2js-render/; an
interrupted export rerun on the same input resumes from it (removed once the
tree is written).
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

export function parseExportArgs(argv: readonly string[]): ExportArgs {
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

export async function runExportCmd(argv: readonly string[]): Promise<number> {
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
      checkpointDir: checkpointDirFor(args.out),
    });
    writeExportResult(result.files, args.out, args.overwrite);
    // The tree is written: the per-module render checkpoint has served.
    rmSync(checkpointDirFor(args.out), { recursive: true, force: true });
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
