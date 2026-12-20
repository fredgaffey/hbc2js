// tool-ux-r4 F6: `hbc2js find-callers <in.hbc> N` — who creates, binds and
// calls function N, from a decode-only bytecode scan (no init, no analysis,
// no decompile). The search is scoped to the target's creator(s), everything
// they transitively create (the closure family) and, when the target lives in
// a Metro module, every function that module's factory owns. Property-name
// matches outside that scope are listed separately as unverified leads.
//
// Register tracking is linear (instruction order, no control flow): a
// tracked register stops being tracked at its next redefinition. That is an
// approximation; every reference carries the instruction it rests on (`via`).
import { closureOwnership, directClosures } from "./deps/closure-owner.ts";
import { scanBundleRegistrations } from "./deps/dscan.ts";
import type { DecodedFunction, Instruction } from "./disasm/decode.ts";
import type { HbcModule } from "./parse/types.ts";

export interface CallerCreator {
  readonly fn: number;
  readonly offset: number;
  readonly op: string;
}

export type CallerBinding =
  | { readonly kind: "env"; readonly fn: number; readonly slot: number }
  | { readonly kind: "property"; readonly fn: number; readonly name: string };

export interface CallerRef {
  /** call: the target is the callee; passed: handed to a call as an argument;
   *  ref: loaded but neither called nor passed here; by-name: a `.name` read of
   *  a property the target was stored under (the object is not verified). */
  readonly kind: "call" | "passed" | "ref" | "by-name";
  readonly fn: number;
  readonly offset: number;
  readonly via: string;
}

export interface NameLead {
  readonly fn: number;
  readonly offset: number;
  readonly name: string;
  readonly module: number | undefined;
}

export interface FindCallersResult {
  readonly target: number;
  readonly module: number | undefined;
  readonly factory: number | undefined;
  readonly creators: readonly CallerCreator[];
  readonly bindings: readonly CallerBinding[];
  readonly refs: readonly CallerRef[];
  /** `.name` reads of a bound property name outside the scope (capped). */
  readonly elsewhere: readonly NameLead[];
  readonly scopeSize: number;
}

type Decode = (mod: HbcModule, index: number) => DecodedFunction;

const CREATE = /^Create(Async|Generator)?Closure(LongIndex)?$/;
const CALL_DIRECT = /^CallDirect/;
const CALL = /^(Call|Construct)(\d|Long|WithNewTarget(Long)?)?$/;
const ENV_STORE = /^Store(NP)?ToEnvironmentL?$/;
const ENV_LOAD = /^LoadFromEnvironmentL?$/;
const PROP_STORE = /^(Put|TryPut|PutNewOwn|PutOwn|Define)\w*By(Id|Name)\w*$/;
const PROP_LOAD = /^(Get|TryGet)ById\w*$/;
/** Instructions whose operand 0 is not a destination register. */
const NO_DEF = /^(Put|TryPut|Store|J|Ret|Throw|Define|Switch|IteratorClose|Debugger|Profile|AsyncBreak|Unreachable|CompleteGenerator|SaveGenerator|StartGenerator)/;

export const ELSEWHERE_CAP = 50;

function fnOperand(insn: Instruction): number | undefined {
  return insn.operands.find((o) => o.role === "function")?.value;
}

function stringOperand(mod: HbcModule, insn: Instruction): string | undefined {
  const o = insn.operands.find((x) => x.role === "string");
  return o === undefined ? undefined : mod.strings.get(o.value);
}

function defines(insn: Instruction): number | undefined {
  const o = insn.operands[0];
  return o !== undefined && o.role === "reg" && !NO_DEF.test(insn.name) ? o.value : undefined;
}

/** Follow `start` (a register holding the target) forward through `fn` from
 *  instruction `from`, reporting calls / passes / bindings. */
function follow(
  mod: HbcModule,
  fn: DecodedFunction,
  from: number,
  start: number,
  how: string,
  out: { refs: CallerRef[]; bindings: CallerBinding[] | undefined },
): void {
  const tracked = new Set<number>([start]);
  let used = false;
  for (let k = from; k < fn.instructions.length && tracked.size > 0; k++) {
    const insn = fn.instructions[k]!;
    const ops = insn.operands;
    const regAt = (j: number): boolean => ops[j] !== undefined && ops[j]!.role === "reg" && tracked.has(ops[j]!.value);
    if ((insn.name === "Mov" || insn.name === "MovLong") && regAt(1)) {
      tracked.add(ops[0]!.value);
      continue;
    }
    if (CALL.test(insn.name)) {
      if (regAt(1)) {
        out.refs.push({ kind: "call", fn: fn.index, offset: insn.offset, via: `${how}; ${insn.name} callee` });
        used = true;
      } else {
        for (let j = 2; j < ops.length; j++) {
          if (regAt(j)) {
            out.refs.push({ kind: "passed", fn: fn.index, offset: insn.offset, via: `${how}; ${insn.name} argument ${j - 2}${j === 2 ? " (this)" : ""}` });
            used = true;
          }
        }
      }
    } else if (out.bindings !== undefined && ENV_STORE.test(insn.name) && regAt(2)) {
      out.bindings.push({ kind: "env", fn: fn.index, slot: ops[1]!.value });
      used = true;
    } else if (out.bindings !== undefined && PROP_STORE.test(insn.name) && regAt(1)) {
      const name = stringOperand(mod, insn);
      if (name !== undefined) {
        out.bindings.push({ kind: "property", fn: fn.index, name });
        used = true;
      }
    }
    const d = defines(insn);
    if (d !== undefined) tracked.delete(d);
  }
  if (!used && out.bindings === undefined) out.refs.push({ kind: "ref", fn: fn.index, offset: fn.instructions[from - 1]?.offset ?? 0, via: how });
}

export function findCallers(mod: HbcModule, decode: Decode, target: number): FindCallersResult {
  const n = mod.functions.length;
  const cache = new Map<number, DecodedFunction>();
  const dec = (i: number): DecodedFunction => {
    let f = cache.get(i);
    if (f === undefined) cache.set(i, (f = decode(mod, i)));
    return f;
  };
  const decM: Decode = (_m, i) => dec(i);
  const creators: CallerCreator[] = [];
  const refs: CallerRef[] = [];
  const bindings: CallerBinding[] = [];
  const createdAt: { fn: number; index: number; reg: number }[] = [];
  for (let i = 0; i < n; i++) {
    let f: DecodedFunction;
    try {
      f = dec(i);
    } catch {
      continue;
    }
    f.instructions.forEach((insn, k) => {
      if (fnOperand(insn) !== target) return;
      if (CREATE.test(insn.name)) {
        creators.push({ fn: i, offset: insn.offset, op: insn.name });
        createdAt.push({ fn: i, index: k, reg: insn.operands[0]!.value });
      } else if (CALL_DIRECT.test(insn.name)) {
        refs.push({ kind: "call", fn: i, offset: insn.offset, via: insn.name });
      }
    });
  }
  // Module ownership (the target's Metro module, when there is one).
  const regs = scanBundleRegistrations(mod, decM).filter((r) => r.moduleId !== null);
  const idOfFactory = new Map(regs.map((r) => [r.factoryFunctionIndex, r.moduleId as number]));
  const kids = (i: number): readonly number[] => {
    try {
      return directClosures(mod, decM, i);
    } catch {
      return [];
    }
  };
  const { owner } = closureOwnership([...idOfFactory.keys()], kids, "ambiguous");
  const factory = owner.get(target);
  const moduleOf = (fn: number): number | undefined => {
    const root = owner.get(fn);
    return root === undefined ? undefined : idOfFactory.get(root);
  };
  // Scope: creators + their transitive closures, plus the owning module.
  const scope = new Set<number>();
  const stack = creators.map((c) => c.fn);
  while (stack.length > 0) {
    const i = stack.pop()!;
    if (scope.has(i)) continue;
    scope.add(i);
    for (const k of kids(i)) stack.push(k);
  }
  // Only the creators' descendants can see the creators' environments.
  const descendants = new Set(scope);
  if (factory !== undefined) for (const [fn, root] of owner) if (root === factory) scope.add(fn);
  // Creation sites: follow the created register.
  for (const c of createdAt) follow(mod, dec(c.fn), c.index + 1, c.reg, "created here", { refs, bindings });
  const envSlots = new Set(bindings.filter((b) => b.kind === "env").map((b) => (b as { slot: number }).slot));
  const names = new Set(bindings.filter((b) => b.kind === "property").map((b) => (b as { name: string }).name));
  const elsewhere: NameLead[] = [];
  const scan = (i: number, inScope: boolean): void => {
    let f: DecodedFunction;
    try {
      f = dec(i);
    } catch {
      return;
    }
    f.instructions.forEach((insn, k) => {
      if (descendants.has(i) && ENV_LOAD.test(insn.name) && envSlots.has(insn.operands[2]!.value)) {
        follow(mod, f, k + 1, insn.operands[0]!.value, `env slot ${insn.operands[2]!.value}`, { refs, bindings: undefined });
      } else if (names.size > 0 && PROP_LOAD.test(insn.name)) {
        const name = stringOperand(mod, insn);
        if (name === undefined || !names.has(name)) return;
        if (inScope) refs.push({ kind: "by-name", fn: i, offset: insn.offset, via: `.${name} read (${insn.name})` });
        else if (elsewhere.length < ELSEWHERE_CAP) elsewhere.push({ fn: i, offset: insn.offset, name, module: moduleOf(i) });
      }
    });
  };
  for (const i of scope) scan(i, true);
  if (names.size > 0) for (let i = 0; i < n; i++) if (!scope.has(i)) scan(i, false);
  const seen = new Set<string>();
  const uniq = refs.filter((r) => {
    const key = `${r.kind}:${r.fn}:${r.offset}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  uniq.sort((a, b) => a.fn - b.fn || a.offset - b.offset);
  return { target, module: moduleOf(target), factory, creators, bindings, refs: uniq, elsewhere, scopeSize: scope.size };
}

export function formatFindCallers(r: FindCallersResult, nameOf: (fn: number) => string): string {
  const label = (fn: number): string => `fn#${fn} ${JSON.stringify(nameOf(fn))}`;
  const lines: string[] = [];
  lines.push(`${label(r.target)}${r.module !== undefined ? ` — module ${r.module} (factory fn#${r.factory})` : r.factory !== undefined ? ` — owned by fn#${r.factory}` : " — not inside a Metro module"}`);
  if (r.creators.length === 0) lines.push("created by: (no closure-creation site found)");
  for (const c of r.creators) lines.push(`created by: ${label(c.fn)} @${c.offset} ${c.op}`);
  for (const b of r.bindings) lines.push(b.kind === "env" ? `bound as: env slot ${b.slot} in ${label(b.fn)}` : `bound as: property .${b.name} (stored in ${label(b.fn)})`);
  lines.push(`references in scope (${r.scopeSize} functions: creator family${r.module !== undefined ? " + module" : ""}):`);
  if (r.refs.length === 0) lines.push("  (none found)");
  for (const x of r.refs) lines.push(`  ${x.kind.padEnd(7)} ${label(x.fn)} @${x.offset}  ${x.via}`);
  if (r.elsewhere.length > 0) {
    lines.push(`same property name read outside the scope (unverified leads${r.elsewhere.length >= ELSEWHERE_CAP ? `, first ${ELSEWHERE_CAP}` : ""}):`);
    for (const e of r.elsewhere) lines.push(`  ${label(e.fn)} @${e.offset}  .${e.name}${e.module !== undefined ? `  module ${e.module}` : ""}`);
  }
  lines.push(`next: hbc2js decompile <in.hbc> --fn <id> --grep <name>  (read a caller)`);
  return `${lines.join("\n")}\n`;
}
