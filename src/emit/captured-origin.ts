// tool-ux-r4 F7: what a captured `_e<env>_<slot>` holds, for the scoped
// render's header (`decompile --fn`). Decode-level and conservative: only a
// slot with exactly one store is described, and only when the stored value's
// definition (a backward linear scan of the storing function) is one of
//   Create*Closure f            -> fn#f "name"
//   LoadConstString             -> the string literal
//   r(d[k]) / i(d[k]) / a(d[k]) -> module <depIds[k]> (Metro require / import
//                                  helpers: factory params 2/3/4, map = param 7)
//   <described>.name            -> `<described> .name` (an export read off it)
//   Mov                         -> its source
// Anything else is left out rather than guessed.
import type { ModuleAnalysis } from "../cfg/types.ts";
import type { Instruction } from "../disasm/decode.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import { scanBundleRegistrations } from "../deps/dscan.ts";
import type { ModuleRegistration } from "../deps/dscan.ts";

const CLOSURE = /^Create(Generator|Async)?Closure(LongIndex)?$/;
const ENV_STORE = /^Store(NP)?ToEnvironmentL?$/;
const GET_BY_ID = /^(Get|TryGet)ById(Short|Long)?$/;
const CALL_N = /^Call[1-4]$/;
const SLOT_NAME = /^_e(\d+)_(\d+)$/;
const MAX_DEPTH = 4;
/** Metro factory params (bytecode LoadParam index: 0 is `this`). */
const REQUIRE_PARAMS = new Map([[2, ""], [3, " (default import)"], [4, " (namespace import)"]]);
const DEP_MAP_PARAM = 7;

export function capturedOrigins(analysis: ModuleAnalysis, names: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const mod = analysis.module;
  let regs: Map<number, ModuleRegistration> | undefined;
  const registration = (fn: number): ModuleRegistration | undefined => {
    if (regs === undefined) {
      regs = new Map();
      try {
        for (const r of scanBundleRegistrations(mod, (_m, i) => analysis.decoded(i))) regs.set(r.factoryFunctionIndex, r);
      } catch {
        /* no registrations: imports stay unresolved */
      }
    }
    return regs.get(fn);
  };
  for (const name of names) {
    const m = SLOT_NAME.exec(name);
    if (m === null) continue;
    const env = Number(m[1]);
    const slot = Number(m[2]);
    const s = analysis.envGraph.slots.find((x) => x.env === env && x.slot === slot);
    const stores = s?.accesses.filter((a) => a.kind === "store") ?? [];
    if (stores.length !== 1) continue;
    const { functionIndex: fn, offset } = stores[0]!;
    let insns: readonly Instruction[];
    try {
      insns = analysis.decoded(fn).instructions;
    } catch {
      continue;
    }
    const at = insns.findIndex((x) => x.offset === offset);
    const store = insns[at];
    if (store === undefined || !ENV_STORE.test(store.name)) continue;
    const defOf = (reg: number, before: number): number => {
      for (let j = before - 1; j >= 0; j--) if (writtenRegisters(insns[j]!).includes(reg)) return j;
      return -1;
    };
    const constOf = (j: number): number | undefined => {
      const d = insns[j];
      if (d === undefined) return undefined;
      if (d.name === "LoadConstZero") return 0;
      if (/^LoadConst(UInt8|Int)$/.test(d.name)) return d.operands[1]!.value;
      return undefined;
    };
    const describe = (j: number, depth: number): string | undefined => {
      const d = insns[j];
      if (d === undefined || depth > MAX_DEPTH) return undefined;
      const op = (k: number): number => d.operands[k]!.value;
      if (CLOSURE.test(d.name)) {
        const f = d.operands.find((o) => o.role === "function")!.value;
        let fname = "";
        try {
          fname = analysis.decoded(f).name;
        } catch {
          /* name unknown */
        }
        return `fn#${f} ${JSON.stringify(fname)}`;
      }
      if (/^LoadConstString(LongIndex)?$/.test(d.name)) return JSON.stringify(mod.strings.get(op(1)));
      if (d.name === "Mov" || d.name === "MovLong") return describe(defOf(op(1), j), depth + 1);
      if (GET_BY_ID.test(d.name)) {
        const prop = d.operands.find((o) => o.role === "string");
        const base = describe(defOf(op(1), j), depth + 1);
        return base === undefined || prop === undefined || !base.startsWith("module ") ? undefined : `${base} .${mod.strings.get(prop.value)}`;
      }
      if (CALL_N.test(d.name) && d.operands.length >= 4) {
        const callee = insns[defOf(op(1), j)];
        const kind = callee !== undefined && callee.name === "LoadParam" ? REQUIRE_PARAMS.get(callee.operands[1]!.value) : undefined;
        if (kind === undefined) return undefined;
        const arg = insns[defOf(op(3), j)];
        if (arg === undefined) return undefined;
        let k: number | undefined;
        let mapIdx: number;
        if (arg.name === "GetByVal") {
          mapIdx = defOf(arg.operands[1]!.value, insns.indexOf(arg));
          k = constOf(defOf(arg.operands[2]!.value, insns.indexOf(arg)));
        } else if (arg.name === "GetByIndex") {
          mapIdx = defOf(arg.operands[1]!.value, insns.indexOf(arg));
          k = arg.operands[2]!.value;
        } else return undefined;
        const map = insns[mapIdx];
        if (k === undefined || map === undefined || map.name !== "LoadParam" || map.operands[1]!.value !== DEP_MAP_PARAM) return undefined;
        const id = registration(fn)?.depIds?.[k];
        return id === undefined ? `module dependency #${k}${kind}` : `module ${id}${kind}`;
      }
      return undefined;
    };
    const what = describe(defOf(store.operands[2]!.value, at), 0);
    if (what !== undefined) out.set(name, what);
  }
  return out;
}
