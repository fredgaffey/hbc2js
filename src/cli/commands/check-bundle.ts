// cli-heads: check-bundle
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { checkBundle } from "../../tooling/check-bundle.ts";
import { USAGE } from "../usage.ts";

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

export async function runCheckBundleCmd(argv: readonly string[]): Promise<number> {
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
