// cli-heads: screens
import { truncationLine } from "../shared/text.ts";

interface ScreensArgs {
  readonly help: boolean;
  readonly artifact: string | undefined;
  readonly all: boolean;
  readonly json: boolean;
}

function parseScreensArgs(argv: readonly string[]): ScreensArgs {
  let help = false;
  let artifact: string | undefined;
  let all = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--artifact") artifact = argv[++i];
    else if (a === "--all") all = true;
    else if (a === "--json") json = true;
  }
  return { help, artifact, all, json };
}

export async function runScreensCmd(argv: readonly string[]): Promise<number> {
  const args = parseScreensArgs(argv);
  if (args.help) {
    process.stdout.write(`hbc2js screens --artifact <dir> [--all] [--json]\n`);
    return 0;
  }
  if (args.artifact === undefined) {
    process.stderr.write("hbc2js: E_USAGE: screens --artifact <dir> [--all] [--json]\n");
    return 2;
  }
  const { ArtifactService } = await import("../../artifact/service.ts");
  const { screens } = await import("../../artifact/screens.ts");
  let svc: InstanceType<typeof ArtifactService>;
  try {
    svc = new ArtifactService(args.artifact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`hbc2js: E_IO: ${message}\n`);
    return 2;
  }
  const result = screens(svc, { all: args.all });
  if (args.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js screens\n`);
  process.stdout.write(`  note: ${result.note}\n`);
  process.stdout.write(`  navigators (${result.totalNavigators}):\n`);
  for (const n of result.navigators) process.stdout.write(`    m:${n.module ?? "-"} fn:${n.fn} kind:${n.kind} via:${n.exportName} evidence:${n.evidence}\n`);
  process.stdout.write(`  screens (${result.totalScreens}):\n`);
  for (const s of result.screens) {
    const comp = s.component !== null ? `component:m:${s.component.module}` : `component:none (${s.componentNote})`;
    process.stdout.write(`    ${s.name} registry:m:${s.registryModule} fn:${s.registryFn} ${comp}\n`);
  }
  const tl = truncationLine(result.totalScreens, result.screens.length, "--all");
  if (tl !== null) process.stdout.write(`  ${tl}\n`);
  process.stdout.write(`  navigateSites (${result.totalNavigateSites}, weak evidence only):\n`);
  for (const s of result.navigateSites) process.stdout.write(`    ${s.name} m:${s.module ?? "-"} fn:${s.fn}\n`);
  return 0;
}
