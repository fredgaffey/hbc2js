// `hbc2js find-callers <in.hbc> N [--json]` — tool-ux-r4 F6 (src/find-callers.ts).
import { readFileSync } from "node:fs";
import { ErrorCode } from "../../errors.ts";
import { parseHbc } from "../../parse/module.ts";
import { decodeFunction } from "../../disasm/decode.ts";
import { findCallers, formatFindCallers } from "../../find-callers.ts";
import { COMMAND_HELP } from "../usage.ts";
import { fail } from "../shared/io.ts";

export function runFindCallers(argv: readonly string[]): number {
  const json = argv.includes("--json");
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${COMMAND_HELP["find-callers"]}\n`);
    return 0;
  }
  const positional = argv.filter((a) => !a.startsWith("--"));
  const [input, idRaw] = positional;
  const target = Number(idRaw);
  if (input === undefined || idRaw === undefined || !Number.isInteger(target) || target < 0) {
    fail(ErrorCode.E_USAGE, "find-callers <in.hbc> N [--json]", 2, json);
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(input);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${input}: ${e instanceof Error ? e.message : String(e)}`, 2, json);
  }
  const mod = parseHbc(bytes);
  if (target >= mod.functions.length) fail(ErrorCode.E_BAD_FUNCTION_ID, `no function ${target} (this bundle has ${mod.functions.length})`, 2, json);
  const r = findCallers(mod, decodeFunction, target);
  if (json) process.stdout.write(`${JSON.stringify(r)}\n`);
  else process.stdout.write(formatFindCallers(r, (i) => decodeFunction(mod, i).name));
  return 0;
}
