// `lowerAsm`: lower a few lines of disassembly through the REAL `planBlock` +
// `lowerInstruction` (src/emit/lower.ts), via a fake `LoweringContext`, so a
// test of one opcode's lowering is three lines and needs no hermesc, no donor
// module and no env graph (docs/specs/05-emitter.md §4, "The lowering seam").
//
// The lines are one basic block and also the whole function, so the
// register-writer facts (`regWrittenOnlyBy` and friends) see exactly these
// writers. The env-graph answers that have no neutral value (`resolveEnv`,
// `shapeKeyFor`, `suspendStateFor`) throw "not faked" unless the case
// supplies them in `ctx`; module tables other than strings and shapes throw
// the same way unless `ctx.mod` supplies a real module.
//
// `tests/gate/emit/lower-asm.test.ts` holds the sentinel that keeps this fake
// equal to production lowering on real fixture blocks.
import type { Diagnostic } from "../../src/errors.ts";
import { classify, fallsThroughFor, type Instruction, type Operand } from "../../src/disasm/decode.ts";
import type { BasicBlock } from "../../src/cfg/types.ts";
import type { Stmt } from "../../src/emit/ast.ts";
import { lit } from "../../src/emit/ast.ts";
import { argumentsReifiedIn, lowerInstruction, planBlock, type LoweringContext, type LoweringTables } from "../../src/emit/lower.ts";
import { fnName } from "../../src/emit/names.ts";
import { printProgram } from "../../src/emit/print.ts";
import { argSlotBase, outgoingCallSlots } from "../../src/emit/semantics.ts";
import { preferredOpcodeTable } from "../../src/parse/layout.ts";
import { getBuiltinTable, getOpcodeTable, getTypeOfIsTable } from "../../src/tables/registry.ts";
import { operandRolesForTable } from "../../src/tables/roles.ts";
import type { OpcodeTableId } from "../../src/tables/types.ts";

export type AsmVersion = 84 | 94 | 96 | 98 | 99;

/** The opcode table a bare version number means: the parser's preferred
 *  candidate for that version (src/parse/layout.ts). */
export function tableForVersion(version: AsmVersion): OpcodeTableId {
  return preferredOpcodeTable(version) ?? fail(`version ${version}`, "no opcode table");
}

export interface LowerAsmCase {
  /** Disassembly lines: `"PutOwnByVal r0, r1, r2, 1"`. `rN` is a register,
   *  `s:"text"` interns a string and stands for its id, anything else is a
   *  number. Operand roles come from the version's opcode table. */
  readonly asm: readonly string[];
  readonly version?: AsmVersion; // default 99
  /** Force a specific opcode-table pin (default `tableForVersion(version)`). */
  readonly table?: OpcodeTableId;
  /** Initial string table; `s:"…"` operands are appended to it. */
  readonly strings?: readonly string[];
  readonly strict?: boolean; // default false
  /** Frame size; default puts the argument slots just above the highest register used. */
  readonly frameSize?: number;
  /** Override any context member (a closureName, an envViewOp answer, a real `mod`…). */
  readonly ctx?: Partial<LoweringContext>;
}

export interface LowerAsmResult {
  /** `printProgram` of every statement, trimmed: the thing to assert on. */
  readonly js: string;
  /** The printed statements of the `i`th lowered instruction only. */
  line(i: number): string;
  readonly stmts: readonly Stmt[];
  /** Statements per block instruction (empty for a consumed/folded one;
   *  `null` for one skipped under `skipUnfaked`). */
  readonly perInsn: readonly (readonly Stmt[] | null)[];
  readonly helpers: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly scratch: boolean;
}

function fail(line: string, msg: string): never {
  throw new Error(`lowerAsm: ${line}: ${msg}`);
}

function splitOperands(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quoted) { cur += c + (text[++i] ?? ""); continue; }
    if (c === '"') quoted = !quoted;
    if (c === "," && !quoted) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out;
}

/** Assemble disassembly lines into decoded-form `Instruction`s for `table`. */
export function assemble(asm: readonly string[], table: OpcodeTableId, strings: string[]): Instruction[] {
  const t = getOpcodeTable(table);
  const roles = operandRolesForTable(t);
  const byName = new Map(t.opcodes.map((d) => [d.name, d]));
  let offset = 0;
  return asm.map((line) => {
    const m = /^\s*([A-Za-z0-9_]+)\s*(.*)$/.exec(line);
    if (m === null) fail(line, "not an instruction");
    const def = byName.get(m[1]!);
    if (def === undefined) fail(line, `unknown mnemonic ${m[1]} in ${table}`);
    const texts = splitOperands(m[2]!);
    if (texts.length !== def.operands.length) fail(line, `${def.name} takes ${def.operands.length} operands in ${table}, got ${texts.length}`);
    const operands: Operand[] = texts.map((s, i) => {
      let value: number;
      if (/^r\d+$/.test(s)) value = Number(s.slice(1));
      else if (s.startsWith("s:")) {
        const text = JSON.parse(s.slice(2)) as string;
        const at = strings.indexOf(text);
        value = at >= 0 ? at : strings.push(text) - 1;
      } else if (/^-?\d+(\.\d+)?$/.test(s)) value = Number(s);
      else fail(line, `operand ${i + 1} "${s}" is not rN, s:"…" or a number`);
      return { type: def.operands[i]!, role: roles[def.n]![i]!, value };
    });
    const length = 1 + def.operands.reduce((n, ty) => n + t.operandTypes[ty].bytes, 0);
    const name = def.name;
    const { kind } = classify(def);
    // Terminators are function.ts's business (structuring), never lowered.
    if (kind !== "normal") fail(line, `${name} is a ${kind} instruction; terminators are not lowered here`);
    const insn: Instruction = { offset, length, opcode: def.n, name, operands, kind, targets: [], fallsThrough: fallsThroughFor(kind) };
    offset += length;
    return insn;
  });
}

/** Thrown when lowering reads a context member the case did not supply. */
export class NotFakedError extends Error {}
const notFaked = (member: string): never => {
  throw new NotFakedError(`lowerAsm: ${member} not faked (pass ctx.${member})`);
};

function fakeTables(strings: readonly string[]): LoweringTables {
  const tables = {
    strings: { count: strings.length, get: (i: number): string => strings[i] ?? notFaked(`mod (string ${i})`) },
    shapes: [],
  } as Record<string, unknown>;
  return new Proxy(tables, {
    get(target, key) {
      if (typeof key === "string" && !(key in target)) notFaked(`mod.${key}`);
      return target[key as string];
    },
  }) as unknown as LoweringTables;
}

export interface LowerInstructionsInput {
  /** The block to lower. */
  readonly block: readonly Instruction[];
  /** The whole function (default: the block). */
  readonly functionInstructions?: readonly Instruction[];
  readonly table: OpcodeTableId;
  readonly version: number;
  readonly strict: boolean;
  readonly frameSize: number;
  readonly fnIndex?: number;
  readonly mod: LoweringTables;
  readonly ctx?: Partial<LoweringContext>;
  /** The real CFG block, when lowering a decoded function's block (its id is
   *  what `slotLiveAfter` looks up in `ctx.cfg`). */
  readonly basicBlock?: BasicBlock;
  /** Sentinel mode: an instruction whose lowering reads an unfaked member is
   *  recorded as `null` in `perInsn` (its partial output dropped) instead of
   *  aborting the block. */
  readonly skipUnfaked?: boolean;
}

/** The engine under `lowerAsm`: real `planBlock` + `lowerInstruction` over
 *  already-decoded instructions (the sentinel feeds it real fixture blocks). */
export function lowerInstructions(input: LowerInstructionsInput): LowerAsmResult {
  const helpers: string[] = [];
  const diagnostics: Diagnostic[] = [];
  let scratch = false;
  const all = input.functionInstructions ?? input.block;
  const last = input.block[input.block.length - 1];
  const block: BasicBlock = input.basicBlock ?? ({
    id: 0,
    start: input.block[0]?.offset ?? 0,
    end: last === undefined ? 0 : last.offset + last.length,
    instructions: input.block,
    succs: [],
    preds: [],
    isHandlerEntry: false,
  } as unknown as BasicBlock);
  const thisExpr = { k: "this" } as const;
  const argsExpr = { k: "argumentsObject" } as const;
  const base: LoweringContext = {
    fn: { index: input.fnIndex ?? 0, instructions: all, header: { flags: { strictMode: input.strict } } },
    version: input.version,
    mod: input.mod,
    builtins: getBuiltinTable(input.table),
    cfg: { blocks: [block], exceptionSuccs: new Map() },
    typeOfIsTable: getTypeOfIsTable(input.table),
    argBase: argSlotBase(input.version, input.frameSize),
    thisExpr,
    argsExpr,
    newTargetExpr: lit("new.target"),
    argumentsReified: argumentsReifiedIn(all),
    paramSlotStores: new Set(),
    paramExpr: (i) => (i === 0 ? thisExpr : { k: "ident", name: `a${i}` }),
    useHelper: (name) => { helpers.push(name); },
    needScratch: () => { scratch = true; },
    diagnostic: (d) => { diagnostics.push(d); },
    resolveEnv: () => notFaked("resolveEnv"),
    envViewOp: () => undefined,
    envViewRead: () => undefined,
    closureEnvView: () => undefined,
    closureFactory: () => false,
    closureName: (fnId) => fnName(fnId),
    loopLocalSlotsAt: () => undefined,
    inlineClosure: () => undefined,
    shapeKeyFor: () => notFaked("shapeKeyFor"),
    suspendStateFor: () => notFaked("suspendStateFor"),
  };
  const f: LoweringContext = { ...base, ...input.ctx };
  const plan = planBlock(block, all, f.argBase, f.mod.strings);
  const perInsn: (Stmt[] | null)[] = [];
  const stmts: Stmt[] = [];
  for (const [i, insn] of input.block.entries()) {
    const before = stmts.length;
    try {
      lowerInstruction(f, insn, i, plan, stmts);
    } catch (e) {
      if (input.skipUnfaked !== true || !(e instanceof NotFakedError)) throw e;
      stmts.length = before;
      perInsn.push(null);
      continue;
    }
    perInsn.push(stmts.slice(before));
  }
  const print = (s: readonly Stmt[]): string => printProgram(s).trim();
  return { js: print(stmts), line: (i) => print(perInsn[i] ?? fail(`line(${i})`, "no such instruction (or skipped)")), stmts, perInsn, helpers, diagnostics, scratch };
}

export function lowerAsm(c: LowerAsmCase): LowerAsmResult {
  const version = c.version ?? 99;
  const table = c.table ?? tableForVersion(version);
  const strings = [...(c.strings ?? [])];
  const insns = assemble(c.asm, table, strings);
  let maxReg = -1;
  for (const i of insns) for (const o of i.operands) if (o.role === "reg") maxReg = Math.max(maxReg, o.value);
  const frameSize = c.frameSize ?? maxReg + 1 + outgoingCallSlots(version);
  return lowerInstructions({ block: insns, table, version, strict: c.strict ?? false, frameSize, mod: fakeTables(strings), ...(c.ctx === undefined ? {} : { ctx: c.ctx }) });
}
