// `hbc2js privacy-report`: moved from src/cli.ts (privacy-report-1214), replayed onto the cli-s4 split.
import { writeFileSync } from "node:fs";
import { Hbc2jsError } from "../../errors.ts";
import { COMMAND_HELP } from "../usage.ts";
import { enableProgress } from "../../util/progress.ts";
import { exitCodeFor } from "../shared/io.ts";

export async function runPrivacyReportCmd(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const outIdx = argv.indexOf("--out");
  const out = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  const input = argv.find((a, i) => !a.startsWith("-") && !(outIdx >= 0 && i === outIdx + 1));
  if (input === undefined || (outIdx >= 0 && out === undefined)) {
    process.stderr.write(`${COMMAND_HELP["privacy-report"]}\n`);
    return 2;
  }
  try {
    const { runPrivacyReport } = await import("../../privacy/run.ts");
    const { formatPrivacyReport } = await import("../../privacy/format.ts");
    const t0 = Date.now();
    if (process.stderr.isTTY || argv.includes("--progress")) enableProgress("privacy-report");
    const report = await runPrivacyReport(input, { deps: !argv.includes("--no-deps"), freshDeps: argv.includes("--fresh-deps"), onCacheNote: (m) => process.stderr.write(`hbc2js privacy-report: ${m}\n`) });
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
