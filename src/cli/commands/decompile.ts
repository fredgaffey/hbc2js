// cli-heads: decompile
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import v8 from "node:v8";
import { ErrorCode, Hbc2jsError } from "../../errors.ts";
import type { OpcodeTableId } from "../../parse/types.ts";
import { runMachineDecompile } from "../../machine.ts";
import { decompile, decompileAst, decompileFunction, decompileTree, nodeCheck } from "../../decompile.ts";
import { splitProject } from "../../split/index.ts";
import { writeSplitResult } from "../../split/write.ts";
import { writeArtifact } from "../../artifact/write.ts";
import { USAGE } from "../usage.ts";
import { exitCodeFor, fail } from "../shared/io.ts";

interface DecompileArgs {
  readonly help: boolean;
  readonly input: string | undefined;
  readonly outPath: string | undefined;
  readonly functionIndex: number | undefined;
  readonly scopedFn: number | undefined;
  readonly verify: boolean;
  readonly emitTree: boolean;
  readonly emitAst: boolean;
  readonly nodeCheck: boolean;
  readonly split: string | undefined;
  /** `--overwrite`: allow `--split` to write a manifest.json artifact
   *  (docs/specs/10-artifact-format.md §1.3/§10 E4) into a directory that
   *  already holds one. Default: refuse. */
  readonly overwrite: boolean;
  readonly opcodeTable: OpcodeTableId | undefined;
  readonly forceV98: boolean;
  readonly strictLayout: boolean;
  readonly stats: boolean;
  /** `--lenient-env`: markers instead of `E_ENV_UNRESOLVED` (review M4-H2). */
  readonly lenientEnv: boolean;
  /** `--jsx` (D20): opt the `jsx-recover` rung in and print JSX. */
  readonly jsx: boolean;
  /** `--no-return-annotations` (H3b): drop the two default-on return header comments. */
  readonly returnAnnotations: boolean;
  readonly json: boolean;
  /** Spec 35: `--evidence` adds the optional evidence block to the machine (--json) reply. */
  readonly evidence: boolean;
  readonly moduleId: number | undefined;
  readonly passes: { readonly none: boolean; readonly skip: readonly string[]; readonly optIn: readonly string[] };
}

function parseDecompileArgs(argv: readonly string[]): DecompileArgs {
  let help = false;
  let input: string | undefined;
  let outPath: string | undefined;
  let functionIndex: number | undefined;
  let scopedFn: number | undefined;
  let verify = true;
  let emitTree = false;
  let emitAst = false;
  let check = true;
  let split: string | undefined;
  let overwrite = false;
  let opcodeTable: OpcodeTableId | undefined;
  let forceV98 = false;
  let strictLayout = false;
  let stats = false;
  let lenientEnv = false;
  let jsx = false;
  let returnAnnotations = true;
  let passesNone = false;
  let json = false;
  let evidence = false;
  let moduleId: number | undefined;
  const skipPasses: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "-o") outPath = argv[++i];
    else if (a === "--passes=none") passesNone = true;
    else if (a === "--json") json = true;
    else if (a === "--evidence") evidence = true;
    else if (a === "--module") moduleId = Number(argv[++i]);
    else if (a.startsWith("--module=")) moduleId = Number(a.slice("--module=".length));
    else if (a === "--no-pass") skipPasses.push(String(argv[++i]));
    else if (a.startsWith("--no-pass=")) skipPasses.push(a.slice("--no-pass=".length));
    else if (a.startsWith("--function=")) functionIndex = Number(a.slice("--function=".length));
    else if (a.startsWith("--fn=")) scopedFn = Number(a.slice("--fn=".length));
    else if (a === "--fn") scopedFn = Number(argv[++i]);
    else if (a === "--no-verify") verify = false;
    else if (a === "--emit-tree") emitTree = true;
    else if (a === "--emit-ast") emitAst = true;
    else if (a === "--no-node-check") check = false;
    else if (a === "--split") split = argv[++i];
    else if (a === "--overwrite") overwrite = true;
    else if (a === "--force-v98-table") forceV98 = true;
    else if (a === "--strict-layout") strictLayout = true;
    else if (a === "--stats") stats = true;
    else if (a === "--lenient-env") lenientEnv = true;
    else if (a === "--jsx") jsx = true;
    else if (a === "--no-return-annotations") returnAnnotations = false;
    else if (a.startsWith("--opcode-table=")) opcodeTable = a.slice("--opcode-table=".length) as OpcodeTableId;
    else if (!a.startsWith("-")) positional.push(a);
  }
  input = positional[0];
  if (outPath === undefined) outPath = positional[1];
  return { help, input, outPath, functionIndex, scopedFn, verify, emitTree, emitAst, nodeCheck: check, split, overwrite, opcodeTable, forceV98, strictLayout, stats, lenientEnv, jsx, returnAnnotations, json, evidence, moduleId, passes: { none: passesNone, skip: skipPasses, optIn: jsx ? ["jsx-recover"] : [] } };
}

function warnIfHeapTooSmall(inputBytes: number, name: string): void {
  const HEAP_PER_INPUT_BYTE = 300;
  const needBytes = inputBytes * HEAP_PER_INPUT_BYTE;
  const limitBytes = v8.getHeapStatistics().heap_size_limit;
  if (needBytes <= limitBytes) return;
  const gb = (n: number): string => (n / 1024 ** 3).toFixed(1);
  process.stderr.write(
    `hbc2js: ${name} is ${(inputBytes / 1024 ** 2).toFixed(1)} MB; decompiling it needs roughly ${gb(needBytes)} GB of heap ` +
      `and this Node's limit is ${gb(limitBytes)} GB.\n` +
      `        Re-run as: node --max-old-space-size=${Math.ceil(needBytes / 1024 ** 2)} $(command -v hbc2js) ${name} ...\n`,
  );
}

/** `hbc2js <input.hbc> [out.js]` — docs/specs/05-emitter.md §1. */
export function runDecompile(argv: readonly string[]): void {
  const args = parseDecompileArgs(argv);
  if (args.help || args.input === undefined) {
    process.stdout.write(USAGE);
    process.exit(args.help ? 0 : 2);
  }
  if (args.moduleId !== undefined && !args.json) {
    // Spec 34: `--module M` is only defined in the machine (--json) path; a
    // text-mode run must not silently decompile the whole bundle instead.
    fail(ErrorCode.E_USAGE, "--module M requires --json (spec 34); use --fn N for a text-mode scoped decompile", 2, false);
  }
  if (args.json) {
    // Spec 34: the machine path handles --fn N / --module M and reports a
    // missing selector itself.
    process.exitCode = runMachineDecompile(args);
    return;
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.input);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.input}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  try {
    const opts = {
      moduleName: basename(args.input),
      verify: args.verify,
      resolveV98Ambiguity: args.forceV98,
      strictLayout: args.strictLayout,
      strictEnv: !args.lenientEnv,
      passes: args.passes,
      ...(args.jsx || !args.returnAnnotations ? { emit: { ...(args.jsx ? { jsx: true } : {}), ...(!args.returnAnnotations ? { returnAnnotations: false } : {}) } } : {}),
      ...(args.opcodeTable !== undefined ? { opcodeTable: args.opcodeTable } : {}),
      ...(args.functionIndex !== undefined ? { functionIndex: args.functionIndex } : {}),
    };
    warnIfHeapTooSmall(bytes.length, basename(args.input));
    if (args.split !== undefined) {
      const result = splitProject(bytes, { moduleName: basename(args.input), ...(args.jsx ? { passes: args.passes, jsx: true } : {}) });
      writeSplitResult(result, args.split);
      for (const d of result.diagnostics) process.stderr.write(`hbc2js --split: ${d}\n`);
      const artifact = writeArtifact({
        bytes,
        splitResult: result,
        outDir: args.split,
        passes: args.passes,
        strictEnv: false,
        form: "flat",
        overwrite: args.overwrite,
      });
      process.stdout.write(
        `hbc2js: wrote ${result.modules.length} module file(s) + index.js + MODULES.json to ${args.split}\n` +
          `hbc2js: wrote artifact manifest.json + index/{functions.jsonl,modules.json,ranges.jsonl} ` +
          `(${artifact.functionCount} functions, ${artifact.moduleCount} modules, ${artifact.rangeCount} ranges) to ${args.split}\n`,
      );
      process.exit(0);
    }
    if (args.scopedFn !== undefined && !Number.isInteger(args.scopedFn)) {
      fail(ErrorCode.E_USAGE, `--fn expects an integer function index`, 2, false);
    }
    let text: string;
    if (args.emitTree) {
      text = decompileTree(bytes, opts);
    } else if (args.emitAst) {
      text = decompileAst(bytes, opts);
    } else if (args.scopedFn !== undefined) {
      const result = decompileFunction(bytes, args.scopedFn, opts);
      text = result.code;
      if (result.decompileDiagnostics > 0) {
        process.stderr.write(`hbc2js: fn#${args.scopedFn} (or a nested closure) could not be decompiled and was stubbed; see the W_FUNCTION_STUBBED diagnostics.\n`);
      }
    } else {
      const result = decompile(bytes, opts);
      text = result.code;
      const unresolved = result.diagnostics.filter((d) => d.code === "W_ENV_UNRESOLVED").length;
      if (unresolved > 0) {
        process.stderr.write(`hbc2js: --lenient-env: ${unresolved} environment access(es) could not be resolved statically and were emitted as __hbc_unresolved_env(...) markers, which THROW when reached. The output is not faithful at those sites.\n`);
      }
      if (result.decompileDiagnostics > 0) {
        process.stderr.write(`hbc2js: ${result.decompileDiagnostics} of ${result.module.functions.length} functions could not be decompiled (stubbed) — each throws a descriptive Error if reached; see the W_FUNCTION_STUBBED diagnostics.\n`);
      }
    }
    // D20: `--jsx` output is JSX, not runnable JS — the faithfulness guard is
    // jsx-recover's offline inverse check (spec 08 §6), not `node --check`.
    if (!args.emitTree && !args.emitAst && args.nodeCheck && !args.jsx) {
      const check = nodeCheck(text);
      if (!check.ok) {
        process.stderr.write(`hbc2js: emitted JavaScript did not pass 'node --check':\n${check.message}\n`);
        if (args.outPath !== undefined) writeFileSync(args.outPath, text);
        process.exit(5);
      }
    }
    if (args.outPath !== undefined) writeFileSync(args.outPath, text);
    else process.stdout.write(text);
    process.exit(0);
  } catch (e) {
    if (e instanceof Hbc2jsError) fail(e.code, e.message, exitCodeFor(e.code), false);
    fail(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e), 1, false);
  }
}
