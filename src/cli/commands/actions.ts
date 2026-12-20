// cli-heads: actions
import { truncationLine } from "../shared/text.ts";

interface ActionsArgs {
  readonly help: boolean;
  readonly artifact: string | undefined;
  readonly all: boolean;
  readonly json: boolean;
}

function parseActionsArgs(argv: readonly string[]): ActionsArgs {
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

export async function runActionsCmd(argv: readonly string[]): Promise<number> {
  const args = parseActionsArgs(argv);
  if (args.help) {
    process.stdout.write(`hbc2js actions --artifact <dir> [--all] [--json]\n`);
    return 0;
  }
  if (args.artifact === undefined) {
    process.stderr.write("hbc2js: E_USAGE: actions --artifact <dir> [--all] [--json]\n");
    return 2;
  }
  const { ArtifactService } = await import("../../artifact/service.ts");
  const { actions } = await import("../../artifact/actions.ts");
  let svc: InstanceType<typeof ArtifactService>;
  try {
    svc = new ArtifactService(args.artifact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`hbc2js: E_IO: ${message}\n`);
    return 2;
  }
  const result = actions(svc, { all: args.all });
  if (args.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js actions\n`);
  process.stdout.write(`  note: ${result.note}\n`);
  process.stdout.write(`  actions (${result.totalActions}):\n`);
  for (const a of result.actions) {
    const creator = a.creator !== null ? `creator:m:${a.creator.module ?? "-"} fn:${a.creator.fn}` : `creator:none (${a.creatorNote})`;
    process.stdout.write(`    ${a.value} ${creator} reducers:${a.reducers.length} dispatchSites:${a.dispatchSites.length}\n`);
  }
  const tl = truncationLine(result.totalActions, result.actions.length, "--all");
  if (tl !== null) process.stdout.write(`  ${tl}\n`);
  return 0;
}
