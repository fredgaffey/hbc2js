// cli-heads: seams
import { readFileSync } from "node:fs";
import { Hbc2jsError } from "../../errors.ts";
import { assertRnDirExists, runSeams } from "../../tooling/seams.ts";
import { USAGE } from "../usage.ts";
import { exitCodeFor } from "../shared/io.ts";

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

export async function runSeamsCmd(argv: readonly string[]): Promise<number> {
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
