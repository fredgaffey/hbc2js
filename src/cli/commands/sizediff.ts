// cli-heads: sizediff
import { readFileSync } from "node:fs";
import { Hbc2jsError } from "../../errors.ts";
import { sizeDiff } from "../../tooling/sizediff.ts";
import { USAGE } from "../usage.ts";
import { exitCodeFor } from "../shared/io.ts";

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

export async function runSizeDiffCmd(argv: readonly string[]): Promise<number> {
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
