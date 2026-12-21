// docs/specs/34-rea-provider.md — the `hbc2js-machine/1` JSON contract.
// Read-only: nothing here writes a file, spawns a process or touches the
// network. Every reply is one JSON object on stdout; callers set the exit code.

import { oldSpaceLimitBytes, scopedHeapBytes } from "./util/heap-reexec.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { decompileFunction } from "./decompile.ts";
import { closureOwnership, directClosures } from "./deps/closure-owner.ts";
import { scanBundleRegistrations } from "./deps/dscan.ts";
import { decodeFunction } from "./disasm/decode.ts";
import { buildStringUses, findRows, formatRow, HUGE_CHARS, loadOrBuildIndex } from "./find-string.ts";
import { ErrorCode, Hbc2jsError } from "./errors.ts";
import type { Diagnostic } from "./errors.ts";
import { readLiterals } from "./parse/buffers.ts";
import { parseHbc } from "./parse/module.ts";
import type { HbcModule, OpcodeTableId } from "./parse/types.ts";
import { listOpcodeTableIds } from "./tables/registry.ts";
import { VERSION } from "./version.ts";
import { cacheApplies } from "./cache/bundle-index.ts";
import { withEvidence } from "./agent/evidence.ts";
import type { EvidenceLabel, EvidenceUnknown } from "./agent/evidence.ts";

export const MACHINE_SCHEMA = "hbc2js-machine/1";
export const MACHINE_CONTRACT = 1;


/** Sorted bytecode versions the opcode-table registry accepts; derived, never hand-written. */
export function supportedHbcVersions(): number[] {
  const out = new Set<number>();
  for (const id of listOpcodeTableIds()) {
    const m = /^hbc(\d+)/.exec(id);
    if (m !== null) out.add(Number(m[1]));
  }
  return [...out].sort((a, b) => a - b);
}

/** Spec 35 Part 1: the optional `evidence` block for a machine reply. Only called under `--evidence`. */
export function machineEvidence(reply: Record<string, unknown>, labels: Readonly<Record<string, EvidenceLabel>>, extra: { passes?: string; unknowns?: readonly EvidenceUnknown[]; limitations?: readonly string[] } = {}): Record<string, unknown> {
  const sha = (reply["input"] as { sha256?: string } | undefined)?.sha256;
  const present: Record<string, EvidenceLabel> = {};
  for (const [k, v] of Object.entries(labels)) if (k in reply) present[k] = v;
  return withEvidence(reply, {
    labels: present,
    ...(extra.unknowns !== undefined ? { unknowns: extra.unknowns } : {}),
    ...(extra.limitations !== undefined ? { limitations: extra.limitations } : {}),
    provenance: { producer: "hbc2js", version: VERSION, ...(sha !== undefined ? { input: { sha256: sha } } : {}), ...(extra.passes !== undefined ? { passes: extra.passes } : {}) },
  });
}

export function versionEvidence(reply: Record<string, unknown>): Record<string, unknown> {
  return machineEvidence(reply, { schema: "observed", kind: "observed", ok: "observed", hbc2js: "observed", contract: "observed", hbcVersions: "derived", node: "observed" });
}

export function infoEvidence(reply: Record<string, unknown>): Record<string, unknown> {
  return machineEvidence(reply, {
    input: "observed", version: "observed", functionCount: "observed", stringCount: "observed", sections: "observed",
    layoutClass: "derived", opcodeTable: "derived", probe: "derived", warnings: "derived", diagnostics: "derived",
  });
}

export function modulesEvidence(reply: Record<string, unknown>): Record<string, unknown> {
  return machineEvidence(reply, { input: "observed", warnings: "derived", metro: "derived", total: "derived", offset: "derived", rows: "derived", next: "derived" });
}

/** The fn-naming pass chose a readable name for some `_fnN` binding in the rendered source. */
export function sourceHasPassNames(source: string): boolean {
  const body = source.split("\n").filter((l) => !l.startsWith("//"));
  return body.some((l) => {
    const m = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/.exec(l);
    return m !== null && !/^_fn\d+$/.test(m[1] as string);
  });
}

export function functionEvidence(reply: Record<string, unknown>, passesNone: boolean, renameOff: boolean = passesNone): Record<string, unknown> {
  const renamed = !renameOff && typeof reply["source"] === "string" && sourceHasPassNames(reply["source"]);
  return machineEvidence(
    reply,
    {
      input: "observed", fn: "observed", name: renamed ? "inferred" : "observed", moduleId: "derived", factoryOf: "derived",
      source: "derived", verified: "derived", warnings: "derived", passes: "observed", error: "derived",
    },
    { passes: passesNone ? "none" : "default" },
  );
}

export function versionReply(): Record<string, unknown> {
  return {
    schema: MACHINE_SCHEMA,
    kind: "version",
    ok: true,
    hbc2js: VERSION,
    contract: MACHINE_CONTRACT,
    hbcVersions: supportedHbcVersions(),
    node: process.versions.node,
  };
}

/** Spec 00 §6.3 exit codes, plus the machine-only codes. */
export function machineExitCode(code: string): number {
  switch (code) {
    case ErrorCode.E_USAGE:
    case ErrorCode.E_IO:
    case ErrorCode.E_BAD_FUNCTION_ID:
      return 2;
    case ErrorCode.E_UNSUPPORTED_VERSION:
    case ErrorCode.E_LAYOUT_AMBIGUOUS:
    case ErrorCode.E_LAYOUT_NO_CANDIDATE:
      return 4;
    case ErrorCode.E_INTERNAL:
      return 1;
    default:
      return 3; // decode / structural / E_RESOURCE
  }
}

export function errorReply(code: string, message: string, context: Record<string, unknown> = {}): Record<string, unknown> {
  // `code`/`message` are repeated at top level: the pre-contract `--info --json`
  // error shape was `{code, message}` and must keep parsing.
  return { schema: MACHINE_SCHEMA, kind: "error", ok: false, code, message, error: { code, message, context } };
}

export function write(reply: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(reply) + "\n");
}

/** Print the error envelope for any thrown value; returns the exit code. */
export function writeError(e: unknown): number {
  if (e instanceof Hbc2jsError) {
    write(errorReply(e.code, e.message, { ...e.context }));
    return machineExitCode(e.code);
  }
  write(errorReply(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e)));
  return 1;
}

function usage(message: string, code: string = ErrorCode.E_USAGE, context: Record<string, unknown> = {}): Hbc2jsError {
  return new Hbc2jsError(code as ErrorCode, message, context);
}

export function readInput(path: string | undefined): Uint8Array {
  if (path === undefined) throw usage("no input file given (try --help)");
  try {
    return readFileSync(path);
  } catch (e) {
    throw usage(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`, ErrorCode.E_IO);
  }
}

export function inputDigest(bytes: Uint8Array): { sha256: string; bytes: number } {
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

export function warningsOf(diagnostics: readonly Diagnostic[]): { code: string; message: string }[] {
  return diagnostics.filter((d) => d.severity === "warn").map((d) => ({ code: d.code, message: d.message }));
}

/** Compile-only syntax check, in process: no child, no temp file, never runs the code.
 *  Wrapped like a CommonJS module body so it accepts what `node --check` accepts. */
export function syntaxCheckInProcess(code: string): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  try {
    new Script(`(function (exports, require, module, __filename, __dirname) {${code}\n})`, { filename: "decompiled.js" });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Fail fast, with the figure, when the heap cannot hold a scoped decompile
 *  (spec 34: E_RESOURCE, never an OOM). Sized for the scoped run
 *  (src/util/heap-reexec.ts `scopedHeapBytes`), not the whole bundle. */
function checkHeap(inputBytes: number): void {
  const need = scopedHeapBytes(inputBytes);
  // The old-space limit, not heap_size_limit (+ young gen, platform-sized).
  const limit = oldSpaceLimitBytes();
  if (need > limit) {
    const requiredMb = Math.ceil(need / 1024 ** 2);
    throw new Hbc2jsError(ErrorCode.E_RESOURCE, `decompiling one function of this ${inputBytes}-byte input needs roughly ${requiredMb} MB of heap; the limit is ${Math.floor(limit / 1024 ** 2)} MB (NODE_OPTIONS=--max-old-space-size)`, {
      hint: `raise --max-old-space-size to at least ${requiredMb}`,
      requiredMb,
      limitMb: Math.floor(limit / 1024 ** 2),
    });
  }
}

interface ModuleRow {
  readonly id: number;
  readonly factoryFn: number;
  readonly deps: readonly number[];
  readonly fnCount: number;
}

/** Metro registrations from the global function's bytecode only (no decompile). */
function scanModules(mod: HbcModule): ModuleRow[] {
  const regs = scanBundleRegistrations(mod, decodeFunction).filter((r) => r.moduleId !== null);
  const { owner } = closureOwnership(
    regs.map((r) => r.factoryFunctionIndex),
    (i) => directClosures(mod, decodeFunction, i),
    "ambiguous",
  );
  const counts = new Map<number, number>();
  for (const [, root] of owner) counts.set(root, (counts.get(root) ?? 0) + 1);
  return regs
    .map((r) => ({ id: r.moduleId as number, factoryFn: r.factoryFunctionIndex, deps: r.depIds ?? [], fnCount: Math.max(1, counts.get(r.factoryFunctionIndex) ?? 1) }))
    .sort((a, b) => a.id - b.id);
}

function intFlag(argv: readonly string[], name: string, dflt: number): number {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const raw = argv[i + 1];
  if (raw === undefined) throw usage(`${name} requires a value (a non-negative integer)`);
  const n = Number(raw);
  if (raw === undefined || raw.trim() === "" || !Number.isInteger(n) || n < 0) throw usage(`${name} expects a non-negative integer, got ${JSON.stringify(raw)}`);
  return n;
}

/** `hbc2js modules <in.hbc> [--json] [--offset N] [--limit N]`; returns the exit code. */
export function runModules(argv: readonly string[]): number {
  try {
    const json = argv.includes("--json");
    const input = argv.find((a, i) => !a.startsWith("-") && !(i > 0 && (argv[i - 1] === "--offset" || argv[i - 1] === "--limit")));
    const offset = intFlag(argv, "--offset", 0);
    const limit = intFlag(argv, "--limit", 500);
    const bytes = readInput(input);
    const mod = parseHbc(bytes);
    const all = scanModules(mod);
    const rows = all.slice(offset, offset + limit);
    const next = offset + limit < all.length ? offset + limit : null;
    if (!json) {
      for (const r of rows) process.stdout.write(`${r.id}\tfn#${r.factoryFn}\tdeps=${r.deps.join(",")}\tfns=${r.fnCount}\n`);
      return 0;
    }
    const modulesReply: Record<string, unknown> = {
      schema: MACHINE_SCHEMA,
      kind: "modules",
      ok: true,
      hbc2js: VERSION,
      input: inputDigest(bytes),
      warnings: warningsOf(mod.diagnostics),
      metro: all.length > 0,
      total: all.length,
      offset,
      rows,
      next,
    };
    write(argv.includes("--evidence") ? modulesEvidence(modulesReply) : modulesReply);
    return 0;
  } catch (e) {
    return argv.includes("--json") ? writeError(e) : writeTextError(e);
  }
}

function writeTextError(e: unknown): number {
  if (e instanceof Hbc2jsError) {
    // Hbc2jsError.message already carries its "CODE: " prefix; print the code once.
    const bare = e.message.startsWith(`${e.code}: `) ? e.message.slice(e.code.length + 2) : e.message;
    process.stderr.write(`hbc2js: ${e.code}: ${bare}\n`);
    return machineExitCode(e.code);
  }
  process.stderr.write(`hbc2js: ${ErrorCode.E_INTERNAL}: ${e instanceof Error ? e.message : String(e)}\n`);
  return 1;
}

export interface MachineDecompileArgs {
  readonly input: string | undefined;
  readonly scopedFn: number | undefined;
  readonly moduleId: number | undefined;
  readonly verify: boolean;
  readonly strictLayout: boolean;
  readonly lenientEnv: boolean;
  readonly passes: { readonly none: boolean; readonly skip: readonly string[]; readonly optIn: readonly string[] };
  readonly opcodeTable?: OpcodeTableId | undefined;
  /** Spec 35: add the optional `evidence` block (off by default; the reply is byte-identical without it). */
  readonly evidence?: boolean | undefined;
}

/** `decompile <in.hbc> --fn N|--module M --json`; returns the exit code. */
export function runMachineDecompile(a: MachineDecompileArgs): number {
  try {
    if (a.scopedFn === undefined && a.moduleId === undefined) throw usage("decompile --json needs --fn N or --module M");
    const bytes = readInput(a.input);
    // fn-fast-1214: the heap preflight is sized for the scoped run --
    // decompileFunction analyses only the target's family (src/cfg/index.ts
    // `scopeTo`). linux-fix-1221: checked before the parse and the module
    // scan, which already outgrow a heap this small: a refused run does no work.
    checkHeap(bytes.length);
    const mod = parseHbc(bytes, { ...(a.strictLayout ? { strictLayout: true } : {}), ...(a.opcodeTable !== undefined ? { opcodeTable: a.opcodeTable } : {}) });
    const rows = scanModules(mod);
    let fn: number;
    let factoryOf: number | null = null;
    if (a.moduleId !== undefined) {
      const row = rows.find((r) => r.id === a.moduleId);
      if (row === undefined) throw usage(`no module ${a.moduleId} in this bundle`, ErrorCode.E_BAD_FUNCTION_ID, { expected: `one of ${rows.length} registered module ids` });
      fn = row.factoryFn;
      factoryOf = row.id;
    } else {
      fn = a.scopedFn as number;
      if (!Number.isInteger(fn) || fn < 0 || fn >= mod.functions.length) {
        throw usage(`function index ${String(a.scopedFn)} is out of range (0..${mod.functions.length - 1})`, ErrorCode.E_BAD_FUNCTION_ID, { functionIndex: a.scopedFn as number });
      }
      factoryOf = rows.find((r) => r.factoryFn === fn)?.id ?? null;
    }
    // Scoped runs are lenient about environments, as text mode is.
    // Same options as the text-mode path, so `source` is byte-equal to it.
    const result = decompileFunction(bytes, fn, {
      moduleName: a.input === undefined ? "input.hbc" : (a.input.split(/[\\/]/).pop() as string),
      verify: a.verify,
      strictLayout: a.strictLayout,
      strictEnv: false,
      passes: a.passes,
      ...(a.opcodeTable !== undefined ? { opcodeTable: a.opcodeTable } : {}),
    });
    const syntax = syntaxCheckInProcess(result.code);
    const { owner } = closureOwnership(
      rows.map((r) => r.factoryFn),
      (i) => directClosures(mod, decodeFunction, i),
      "ambiguous",
    );
    const ownerFn = owner.get(fn);
    const moduleId = factoryOf ?? (ownerFn === undefined ? null : (rows.find((r) => r.factoryFn === ownerFn)?.id ?? null));
    const reply: Record<string, unknown> = {
      schema: MACHINE_SCHEMA,
      kind: "function",
      ok: syntax.ok,
      hbc2js: VERSION,
      input: inputDigest(bytes),
      warnings: warningsOf(result.diagnostics),
      fn,
      name: decodeFunction(mod, fn).name,
      moduleId,
      factoryOf,
      source: result.code,
      verified: { structurer: a.verify, syntax: syntax.ok },
      passes: a.passes.none ? "none" : "default",
    };
    const out = (): Record<string, unknown> => (a.evidence === true ? functionEvidence(reply, a.passes.none, a.passes.none || a.passes.skip.includes("fn-naming")) : reply);
    if (!syntax.ok) {
      reply.error = { code: "E_SYNTAX", message: syntax.message, context: {} };
      write(out());
      return 5;
    }
    write(out());
    return 0;
  } catch (e) {
    return writeError(e);
  }
}

export interface StringUseRow {
  readonly sid: number;
  readonly string: string;
  /** Functions whose bytecode loads this string (sorted). */
  readonly fns: readonly number[];
  /** Metro module ids owning those functions (sorted). */
  readonly modules: readonly number[];
  /** Functions that build an object/array literal from a buffer holding this
   *  string (`NewObjectWithBuffer`/`NewArrayWithBuffer`), e.g. `{dsn: "https://..."}`.
   *  Their modules are included in `modules`. */
  readonly bufferFns: readonly number[];
}

/** String ids an object/array-literal-from-buffer instruction materialises
 *  (keys and values), or [] when the operands can't be read. */
function literalBufferStringIds(mod: HbcModule, insn: { readonly name: string; readonly operands: readonly { readonly role: string; readonly value: number }[] }): number[] {
  const ops = insn.operands;
  const lit = ops.find((o) => o.role === "literalOffset");
  if (lit === undefined) return [];
  const v = mod.header.version;
  const ids: number[] = [];
  const take = (buf: Uint8Array, off: number, n: number) => {
    for (const x of readLiterals(buf, off, n, v).values) if (x.kind === "string") ids.push(x.stringId);
  };
  try {
    if (insn.name.startsWith("NewArrayWithBuffer")) take(mod.literalValueBuffer, ops[ops.length - 1]!.value, ops[2]?.value ?? 0);
    else if (insn.name.startsWith("NewObjectWithBuffer")) {
      const shapeOp = ops.find((o) => o.role === "shape");
      if (shapeOp !== undefined) {
        const shape = mod.shapes[shapeOp.value];
        if (shape === undefined) return [];
        take(mod.objKeyBuffer, shape.keyBufferOffset, shape.numProps);
        take(mod.literalValueBuffer, lit.value, shape.numProps);
      } else if (ops.length === 5) {
        take(mod.objKeyBuffer, ops[3]!.value, ops[2]!.value);
        take(mod.objValueBuffer, ops[4]!.value, ops[2]!.value);
      }
    }
  } catch {
    return ids;
  }
  return ids;
}

/** Every load of a wanted string id: by an instruction operand (`uses`) or
 *  through an object/array literal buffer (`bufUses`), plus the number of
 *  functions that could not be decoded. One decode pass over every function. */
function scanStringUses(mod: HbcModule, want: (sid: number) => boolean): { uses: Map<number, Set<number>>; bufUses: Map<number, Set<number>>; undecodable: number } {
  const uses = new Map<number, Set<number>>();
  const bufUses = new Map<number, Set<number>>();
  let undecodable = 0;
  for (let f = 0; f < mod.functions.length; f++) {
    let fn;
    try {
      fn = decodeFunction(mod, f);
    } catch {
      undecodable++;
      continue;
    }
    for (const insn of fn.instructions) {
      for (const op of insn.operands) {
        if (op.role === "literalOffset") {
          for (const sid of literalBufferStringIds(mod, insn)) {
            if (!want(sid)) continue;
            let set = bufUses.get(sid);
            if (set === undefined) bufUses.set(sid, (set = new Set()));
            set.add(f);
          }
          continue;
        }
        if (op.role !== "string" || !want(op.value)) continue;
        let set = uses.get(op.value);
        if (set === undefined) uses.set(op.value, (set = new Set()));
        set.add(f);
      }
    }
  }
  return { uses, bufUses, undecodable };
}

/** Function -> Metro module id, from the global function's registrations. */
function scanModuleOfFn(mod: HbcModule): { moduleOfFn: Map<number, number>; moduleCount: number } {
  const moduleOfFn = new Map<number, number>();
  const regs = scanBundleRegistrations(mod, decodeFunction).filter((r) => r.moduleId !== null);
  const idOfFactory = new Map(regs.map((r) => [r.factoryFunctionIndex, r.moduleId as number]));
  const { owner } = closureOwnership([...idOfFactory.keys()], (i) => directClosures(mod, decodeFunction, i), "ambiguous");
  for (const [fn, root] of owner) {
    const id = idOfFactory.get(root);
    if (id !== undefined) moduleOfFn.set(fn, id);
  }
  return { moduleOfFn, moduleCount: regs.length };
}

/** The whole-bundle facts `findStringUses` derives, for every string id at
 *  once: what src/cache/bundle-index.ts persists so a later query on the same
 *  bundle skips the decode. Function lists are sorted ascending;
 *  `moduleOfFn` keeps its discovery order. */
export interface StringUseIndex {
  readonly uses: ReadonlyMap<number, readonly number[]>;
  readonly bufUses: ReadonlyMap<number, readonly number[]>;
  readonly undecodable: number;
  readonly moduleOfFn: ReadonlyMap<number, number>;
  readonly moduleCount: number;
}

const sortedLists = (m: Map<number, Set<number>>): Map<number, number[]> => new Map([...m].map(([k, v]) => [k, [...v].sort((a, b) => a - b)]));

/** Build the string-use index for every string of `mod` (one decode pass). */
export function buildStringUseIndex(mod: HbcModule): StringUseIndex {
  const { uses, bufUses, undecodable } = scanStringUses(mod, () => true);
  return { uses: sortedLists(uses), bufUses: sortedLists(bufUses), undecodable, ...scanModuleOfFn(mod) };
}

/** The decode-only core of `find-string` (also used by `privacy-report`):
 *  every string-table entry for which `test` is true, with the functions that
 *  load it and their Metro modules. One decode pass over every function; no
 *  decompile. Strings used only from literal buffers get `fns: []`. With
 *  `index` (a `buildStringUseIndex` of this same module, possibly from the
 *  on-disk cache) nothing is decoded; the result is identical. */
export function findStringUses(mod: HbcModule, test: (s: string) => boolean, index?: StringUseIndex): { rows: StringUseRow[]; undecodable: number; moduleOfFn: Map<number, number>; moduleCount: number } {
  const matched = new Map<number, string>();
  for (let sid = 0; sid < mod.strings.count; sid++) {
    const s = mod.strings.get(sid);
    if (test(s)) matched.set(sid, s);
  }
  let uses: ReadonlyMap<number, readonly number[]> = new Map();
  let bufUses: ReadonlyMap<number, readonly number[]> = new Map();
  let undecodable = 0;
  // Function -> Metro module id, from the global function's registrations.
  let moduleOfFn = new Map<number, number>();
  let moduleCount = 0;
  if (matched.size > 0) {
    if (index !== undefined) {
      ({ uses, bufUses, undecodable, moduleCount } = index);
      moduleOfFn = new Map(index.moduleOfFn);
    } else {
      const scanned = scanStringUses(mod, (sid) => matched.has(sid));
      uses = sortedLists(scanned.uses);
      bufUses = sortedLists(scanned.bufUses);
      undecodable = scanned.undecodable;
      ({ moduleOfFn, moduleCount } = scanModuleOfFn(mod));
    }
  }
  const rows = [...matched].map(([sid, string]) => {
    const fns = [...(uses.get(sid) ?? [])];
    const bufferFns = [...(bufUses.get(sid) ?? [])];
    const modules = [...new Set([...fns, ...bufferFns].map((f) => moduleOfFn.get(f)).filter((m): m is number => m !== undefined))].sort((a, b) => a - b);
    return { sid, string, fns, modules, bufferFns };
  });
  return { rows, undecodable, moduleOfFn, moduleCount };
}

export const FIND_STRING_USAGE = "usage: hbc2js find-string <in.hbc> <regex> [--json] [-i] [--limit N] [--full] [--all] [--no-cache]";

/** `hbc2js find-string <in.hbc> <regex> ...` (haiku-exp round 1 F10, round 2
 *  R2-R4/R8/R11): string-table entries matching <regex>, each with the
 *  functions that use it (an instruction operand, or a literal buffer the
 *  function materialises; src/find-string.ts), those functions' Metro
 *  modules, a preview window and a triage tag. Decode-only (no decompile);
 *  the decode is cached per bundle hash. */
export function runFindString(argv: readonly string[]): number {
  const json = argv.includes("--json");
  try {
    const positional: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--limit") i++;
      else if (["-i", "--json", "--ignore-case", "--evidence", "--full", "--all", "--no-cache"].includes(a)) continue;
      else positional.push(a);
    }
    const [input, pattern] = positional;
    if (input === undefined || pattern === undefined) throw new Hbc2jsError(ErrorCode.E_USAGE, FIND_STRING_USAGE);
    let re: RegExp;
    try {
      re = new RegExp(pattern, argv.includes("-i") || argv.includes("--ignore-case") ? "i" : "");
    } catch (e) {
      throw new Hbc2jsError(ErrorCode.E_USAGE, `find-string: bad regex (JavaScript RegExp syntax): ${e instanceof Error ? e.message : String(e)}`);
    }
    const limit = intFlag(argv, "--limit", 500);
    const full = argv.includes("--full");
    const bytes = readInput(input);
    const mod = parseHbc(bytes);
    // One cache (docs/specs/38-bundle-index-cache.md): off for --no-cache,
    // HBC2JS_NO_CACHE and bundles under HBC2JS_CACHE_MIN_BYTES.
    const useCache = !argv.includes("--no-cache") && cacheApplies(bytes);
    const { index, cached } = loadOrBuildIndex(
      bytes,
      () => {
        const { uses, undecodable } = buildStringUses(mod, decodeFunction);
        // Function -> Metro module id, from the global function's registrations.
        const moduleOfFn = new Map<number, number>();
        const regs = scanBundleRegistrations(mod, decodeFunction).filter((r) => r.moduleId !== null);
        const idOfFactory = new Map(regs.map((r) => [r.factoryFunctionIndex, r.moduleId as number]));
        const { owner } = closureOwnership([...idOfFactory.keys()], (i) => directClosures(mod, decodeFunction, i), "ambiguous");
        for (const [fn, root] of owner) {
          const id = idOfFactory.get(root);
          if (id !== undefined) moduleOfFn.set(fn, id);
        }
        return { uses, moduleOfFn, undecodable };
      },
      { useCache, note: (m) => process.stderr.write(`hbc2js find-string: ${m}\n`) },
    );
    const { rows: all, hidden } = findRows(mod.strings.count, (sid) => mod.strings.get(sid), re, index, { all: argv.includes("--all") });
    const rows = all.slice(0, limit);
    const nextFor = (fns: readonly number[]): string | undefined => (fns.length > 0 ? `hbc2js decompile ${input} --fn ${fns[0]}` : undefined);
    const firstUsed = rows.find((r) => r.tag === "code-used") ?? rows.find((r) => r.fns.length > 0);
    if (!json) {
      for (const r of rows) process.stdout.write(`${formatRow(r, full)}\n`);
      const say = (m: string): boolean => process.stderr.write(`hbc2js find-string: ${m}\n`);
      if (all.length > rows.length) say(`${all.length} matches, showing ${rows.length} (--limit N)`);
      if (hidden.length > 0) {
        const eg = hidden.slice(0, 5).map((h) => `s${h.sid} (${h.length} chars, fns=${h.fns.join(",") || "-"})`).join(", ");
        say(`${hidden.length} match(es) inside huge literals (> ${HUGE_CHARS} chars: embedded scripts/libraries) hidden: ${eg}${hidden.length > 5 ? ", ..." : ""}; --all lists them`);
      }
      if (index.undecodable > 0) say(`${index.undecodable} function(s) could not be decoded and were skipped`);
      if (rows.length > 0) say(`${FIND_STRING_NOTE}${firstUsed !== undefined ? `; next: ${nextFor(firstUsed.fns)}` : ""}`);
      return 0;
    }
    const out = rows.map((r) => {
      const next = nextFor(r.fns);
      return { ...r, ...(next !== undefined ? { next } : {}) };
    });
    write({ schema: MACHINE_SCHEMA, kind: "strings", ok: true, hbc2js: VERSION, input: inputDigest(bytes), warnings: warningsOf(mod.diagnostics), pattern, note: FIND_STRING_NOTE, cache: useCache ? (cached ? "hit" : "miss") : "off", total: all.length, undecodable: index.undecodable, hiddenHuge: hidden, rows: out });
    return 0;
  } catch (e) {
    return json ? writeError(e) : writeTextError(e);
  }
}

/** R11: what a hit is, and is not. */
export const FIND_STRING_NOTE = "string-table hits, not proof of a call: read the function before concluding";
