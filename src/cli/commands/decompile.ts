// cli-heads: decompile
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { ErrorCode, Hbc2jsError } from "../../errors.ts";
import type { OpcodeTableId } from "../../parse/types.ts";
import { runMachineDecompile } from "../../machine.ts";
import { decompile, decompileAst, decompileFunction, decompileTree, nodeCheck } from "../../decompile.ts";
import { splitProject } from "../../split/index.ts";
import { writeSplitResult } from "../../split/write.ts";
import { writeArtifact } from "../../artifact/write.ts";
import { USAGE } from "../usage.ts";
import { scanStoreFor } from "../../cache/bundle-index.ts";
import { parseHbc } from "../../parse/module.ts";
import { scanBundleRegistrations } from "../../deps/dscan.ts";
import { decodeFunction } from "../../disasm/decode.ts";
import { exitCodeFor, fail } from "../shared/io.ts";
import { wantProgress, warnIfHeapTooSmall } from "../shared/heap.ts";
import { enableProgress } from "../../util/progress.ts";
import { currentInvocation, envUnresolvedHint, rerunCommand } from "../../util/cli-rerun.ts";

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
  readonly withPrelude: boolean;
  readonly grep: string | undefined;
  /** `--progress`: progress lines on stderr even when stderr is not a TTY. */
  readonly progress: boolean;
  readonly passes: { readonly none: boolean; readonly skip: readonly string[]; readonly optIn: readonly string[] };
}

export function parseDecompileArgs(argv: readonly string[]): DecompileArgs {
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
  let withPrelude = false;
  let grep: string | undefined;
  let progressFlag = false;
  const skipPasses: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") help = true;
    else if (a === "-o" || a === "--out") outPath = argv[++i];
    else if (a.startsWith("--out=")) outPath = a.slice("--out=".length);
    else if (a === "--progress") progressFlag = true;
    else if (a === "--with-prelude") withPrelude = true;
    else if (a === "--body-only") withPrelude = false;
    else if (a === "--grep") grep = argv[++i];
    else if (a.startsWith("--grep=")) grep = a.slice("--grep=".length);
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
  return { help, input, outPath, functionIndex, scopedFn, verify, emitTree, emitAst, nodeCheck: check, split, overwrite, opcodeTable, forceV98, strictLayout, stats, lenientEnv, jsx, returnAnnotations, json, evidence, moduleId, progress: progressFlag, withPrelude, grep, passes: { none: passesNone, skip: skipPasses, optIn: jsx ? ["jsx-recover"] : [] } };
}

/** `hbc2js <input.hbc> [out.js]` — docs/specs/05-emitter.md §1. */
export function runDecompile(argv: readonly string[]): void {
  const args = parseDecompileArgs(argv);
  if (args.help || args.input === undefined) {
    process.stdout.write(USAGE);
    process.exit(args.help ? 0 : 2);
  }
  if (args.moduleId !== undefined && !args.json) {
    // tool-ux-r4 F2: text-mode `--module M` = the scoped render of M's factory.
    let factory: number | undefined;
    try {
      factory = moduleFactoryFn(readFileSync(args.input), args.moduleId);
    } catch (e) {
      fail(ErrorCode.E_IO, `cannot read ${args.input}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
    }
    if (factory === undefined) fail(ErrorCode.E_BAD_FUNCTION_ID, `no module ${String(args.moduleId)} in this bundle (hbc2js modules ${args.input} lists them)`, 2, false);
    process.stderr.write(`hbc2js: module ${String(args.moduleId)} = factory fn#${factory}\n`);
    runDecompile([...argv.filter((a, i) => a !== "--module" && argv[i - 1] !== "--module" && !a.startsWith("--module=")), "--fn", String(factory)]);
    return;
  }
  if (args.json) {
    // Spec 34: the machine path handles --fn N / --module M and reports a
    // missing selector itself.
    process.exitCode = args.outPath === undefined ? runMachineDecompile(args) : machineReplyToFile(args, args.outPath);
    return;
  }
  if (wantProgress(args.progress, false) && args.scopedFn === undefined) enableProgress("decompile");
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.input);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.input}: ${e instanceof Error ? e.message : String(e)}${args.outPath !== undefined ? ` (no output was written to ${args.outPath})` : ""}`, 2, false);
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
    // fn-fast-1214: a scoped --fn run analyses only the function's family,
    // not the bundle, so the whole-bundle heap estimate does not apply.
    warnIfHeapTooSmall(bytes.length, basename(args.input), args.scopedFn !== undefined);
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
      // Scoped runs are lenient about environments by default (round-2 R9):
      // one unresolvable access must not cost the whole function.
      const target = args.scopedFn;
      const scanStore = scanStoreFor(bytes, (m) => process.stderr.write(`hbc2js decompile --fn: ${m}\n`));
      const result = decompileFunction(bytes, target, {
        ...opts,
        emit: { ...opts.emit, omitPrelude: !args.withPrelude, resolveCaptures: true },
        strictEnv: false,
        analysis: {
          ...(scanStore !== undefined ? { scanStore } : {}),
          onScope: (s: { readonly family: number; readonly total: number }) =>
            process.stderr.write(`hbc2js: fn#${target}: analysing ${s.family} of ${s.total} functions (its closure family; the rest of the bundle is only scanned)\n`),
        },
      });
      text = result.code;
      const unresolved = result.diagnostics.filter((d) => d.code === "W_ENV_UNRESOLVED").length;
      if (unresolved > 0) {
        process.stderr.write(`hbc2js: fn#${target}: ${unresolved} environment access(es) could not be resolved and are emitted as __hbc_unresolved_env(...) markers (scoped runs are always lenient).\n`);
      }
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
    if (args.grep !== undefined && args.scopedFn !== undefined) {
      // tool-ux-r4 F12: only the matching lines, each tagged fn#ID:LINE (the
      // nearest enclosing `// fn#N` marker); exit 1 when nothing matches.
      const re = new RegExp(args.grep);
      let fnId = args.scopedFn;
      const hits: string[] = [];
      text.split("\n").forEach((line, i) => {
        const m = /^\s*\/\/ fn#(\d+)\b/.exec(line);
        if (m !== null) fnId = Number(m[1]);
        else if (re.test(line)) hits.push(`fn#${fnId}:${i + 1}: ${line.trim()}`);
      });
      if (hits.length > 0) process.stdout.write(`${hits.join("\n")}\n`);
      process.exit(hits.length > 0 ? 0 : 1);
    }
    if (args.outPath !== undefined) writeFileSync(args.outPath, text);
    else process.stdout.write(text);
    process.exit(0);
  } catch (e) {
    // `-o`: say so when the error means nothing was written there.
    const noOut = args.outPath !== undefined ? ` (no output was written to ${args.outPath})` : "";
    if (e instanceof Hbc2jsError && e.code === ErrorCode.E_ENV_UNRESOLVED) {
      fail(e.code, envUnresolvedHint(e.message, rerunCommand(currentInvocation(), { addArgs: ["--lenient-env"] })) + noOut, exitCodeFor(e.code), false);
    }
    if (e instanceof Hbc2jsError) fail(e.code, e.message + noOut, exitCodeFor(e.code), false);
    fail(ErrorCode.E_INTERNAL, (e instanceof Error ? e.message : String(e)) + noOut, 1, false);
  }
}

/** R7 (findstr-r3-1214): `decompile --json -o FILE` writes the machine reply
 *  (error replies included) to FILE; returns the reply exit code. */
function machineReplyToFile(args: Parameters<typeof runMachineDecompile>[0], outPath: string): number {
  // R7 (findstr-r3-1214): `-o` gets the reply, error replies included.
  const chunks: string[] = [];
  const stdoutWrite = process.stdout.write;
  process.stdout.write = ((c: string | Uint8Array): boolean => (chunks.push(typeof c === "string" ? c : Buffer.from(c).toString("utf8")), true)) as typeof process.stdout.write;
  let code: number;
  try {
    code = runMachineDecompile(args);
  } finally {
    process.stdout.write = stdoutWrite;
  }
  try {
    writeFileSync(outPath, chunks.join(""));
  } catch (e) {
    process.stdout.write(chunks.join(""));
    fail(ErrorCode.E_IO, `cannot write ${outPath}: ${e instanceof Error ? e.message : String(e)} (the reply went to stdout)`, 2, false);
  }
  process.stderr.write(`hbc2js decompile: wrote the ${code === 0 ? "reply" : `error reply (exit ${code})`} to ${outPath}\n`);
  return code;
}

function moduleFactoryFn(bytes: Uint8Array, moduleId: number): number | undefined {
  const mod = parseHbc(bytes);
  return scanBundleRegistrations(mod, decodeFunction).find((r) => r.moduleId === moduleId)?.factoryFunctionIndex;
}
