// cli-heads: trace-prop
import { truncationLine } from "../shared/text.ts";

interface TracePropArgs {
  readonly help: boolean;
  readonly name: string | undefined;
  readonly artifact: string | undefined;
  readonly module: number | undefined;
  readonly all: boolean;
  readonly json: boolean;
}

function parseTracePropArgs(argv: readonly string[]): TracePropArgs {
  let help = false;
  let name: string | undefined;
  let artifact: string | undefined;
  let moduleArg: string | undefined;
  let all = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--artifact") artifact = argv[++i];
    else if (a === "--module") moduleArg = argv[++i];
    else if (a === "--all") all = true;
    else if (a === "--json") json = true;
    else if (name === undefined && !a.startsWith("-")) name = a;
  }
  const module = moduleArg === undefined ? undefined : Number(moduleArg);
  return { help, name, artifact, module, all, json };
}

function tracePropRowLine(r: import("../../artifact/trace-prop.ts").TracePropRow): string {
  return `m:${r.module ?? "-"} fn:${r.fn} ${r.kind} n:${r.n}`;
}

export async function runTracePropCmd(argv: readonly string[]): Promise<number> {
  const args = parseTracePropArgs(argv);
  if (args.help) {
    process.stdout.write(`hbc2js trace-prop <name> --artifact <dir> [--module N] [--all] [--json]\n`);
    return 0;
  }
  if (args.name === undefined || args.artifact === undefined) {
    process.stderr.write("hbc2js: E_USAGE: trace-prop <name> --artifact <dir> [--module N] [--all] [--json]\n");
    return 2;
  }
  const { ArtifactService } = await import("../../artifact/service.ts");
  const { traceProp } = await import("../../artifact/trace-prop.ts");
  let svc: InstanceType<typeof ArtifactService>;
  try {
    svc = new ArtifactService(args.artifact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`hbc2js: E_IO: ${message}\n`);
    return 2;
  }
  if (args.module !== undefined && !svc.hasModule(args.module)) {
    process.stderr.write(`hbc2js: E_USAGE: --module ${args.module}: no such module in this artifact (see \`hbc2js query module ${args.module} --artifact <dir>\`)\n`);
    return 2;
  }
  const result = traceProp(svc, args.name, { ...(args.module !== undefined ? { module: args.module } : {}), all: args.all });
  if (args.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  process.stdout.write(`hbc2js trace-prop ${args.name}\n`);
  process.stdout.write(`  note: ${result.note}\n`);
  if (!result.found) {
    process.stdout.write(`  no string literal named "${args.name}" found in this artifact's string table\n`);
    return 0;
  }
  for (const r of result.rows) process.stdout.write(`  ${tracePropRowLine(r)}\n`);
  const tl = truncationLine(result.total, result.rows.length, "--all");
  if (tl !== null) process.stdout.write(`  ${tl}\n`);
  process.stdout.write(`  total:${result.total}\n`);
  return 0;
}
