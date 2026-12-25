// `hbc2js deps` argument parsing -- docs/DECISIONS.md D17/D17a/D17b. Kept out
// of src/cli.ts (which runs on import) so its flags are unit-testable.

export interface DepsArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly out: string | undefined;
  /** A former network flag of `deps`; those lookups are `hbc2js download packages`. */
  readonly movedFlag: string | undefined;
  readonly sigdb: string | undefined;
  readonly noSharedDb: boolean;
  readonly minInstr: number | undefined;
  readonly json: boolean;
  readonly exhaustive: boolean;
  readonly known: string | undefined;
}

export function parseDepsArgs(argv: readonly string[]): DepsArgs {
  let help = false;
  let input: string | undefined;
  let out: string | undefined;
  let movedFlag: string | undefined;
  let sigdb: string | undefined;
  let noSharedDb = false;
  let minInstr: number | undefined;
  let json = false;
  let exhaustive = false;
  let known: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--out") out = argv[++i];
    else if (a === "--confirm" || a === "--confirm-cache" || a === "--confirm-jobs" || a === "--online") movedFlag ??= a;
    else if (a === "--offline") continue; // always offline; accepted for older scripts
    else if (a === "--sigdb") sigdb = argv[++i];
    else if (a === "--no-shared-db") noSharedDb = true;
    else if (a === "--min-instr") minInstr = Number(argv[++i]);
    else if (a === "--json") json = true;
    else if (a === "--exhaustive") exhaustive = true;
    else if (a === "--known") known = argv[++i];
    else if (input === undefined && !a.startsWith("-")) input = a;
  }
  return { help, input, out, movedFlag, sigdb, noSharedDb, minInstr, json, exhaustive, known };
}
