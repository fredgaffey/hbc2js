// Landing plan boothost BH4: the TEST stand-in for the engine port
// (src/harness/boot-host/engine.ts). Runs the assembled boot source in a Node
// `vm` context that emulates the Hermes CLI's global surface, nothing more:
// `print`, no `Intl` / `TextEncoder` and no Promise `@@toStringTag` (Hermes
// prints a promise as [object Object]) (so the prelude's stand-ins take the same
// branch as on the v96 VM), microtasks drained after each turn, a macrotask
// queue drained after the script, and an uncaught error reported on stderr
// with status 1. It proves host logic, never a verdict: no src/ module may
// import it (tests/gate/harness/node-vm-engine.test.ts).
import vm from "node:vm";
import type { Engine } from "../../src/harness/boot-host/engine.ts";
import type { HermesRunResult } from "../../src/harness/hermes-vm.ts";

export interface NodeVmEngineOptions {
  /** Simulate the first N runs being killed (SIGKILL, empty output): the
   *  host's one-retry policy is then exercised without a loaded machine. */
  readonly killFirst?: number;
  /** What the engine claims about class private members (default true). */
  readonly parsesPrivate?: boolean;
}

/** The adapter plus what the host asked of it (run clocks, disposals). */
export interface NodeVmEngine extends Engine {
  readonly timeouts: number[];
  readonly disposed: number;
}

function result(stdout: string, stderr: string, status: number | null, timedOut: boolean, signal: string | null = null): HermesRunResult {
  const raw = stdout + stderr;
  return { ok: status === 0 && !timedOut && signal === null, timedOut, lines: raw.split("\n").filter((l) => l !== ""), raw, status, signal, stdout, stderr };
}

export function nodeVmEngine(o: NodeVmEngineOptions = {}): NodeVmEngine {
  let runs = 0;
  const timeouts: number[] = [];
  const self: NodeVmEngine & { disposed: number } = {
    timeouts,
    disposed: 0,
    kind: "node-vm",
    vm: { hbcVersion: 0, path: "node-vm" },
    parserPath: "node-vm",
    parsesPrivate: () => o.parsesPrivate ?? true,
    // microtaskMode "afterEvaluate" drains jobs after the script and every task
    microtasks: () => "engine",
    load(source) {
      let script: vm.Script;
      try {
        script = new vm.Script(source, { filename: "boot.js" });
      } catch (e) {
        return { ok: false, why: `node-vm could not parse the prelude+bundle: ${String(e)}` };
      }
      return {
        ok: true,
        dispose: () => { self.disposed++; },
        run(timeoutMs) {
          runs++;
          timeouts.push(timeoutMs);
          if (runs <= (o.killFirst ?? 0)) return result("", "", null, false, "SIGKILL");
          let out = "";
          // the Hermes adapter spawns with TZ=UTC; Node reads TZ on change
          const tz = process.env.TZ;
          process.env.TZ = "UTC";
          // A plain V8 global (DONT_CONTEXTIFY), as Hermes has: a contextified
          // global's interceptor writes an assigned value OVER what an accessor's
          // setter defined, so the prelude's `__d` / `__r` set-traps (and any
          // other assign-trap) silently lost their wrapped function (BH5).
          const ctx = vm.createContext(vm.constants.DONT_CONTEXTIFY, { microtaskMode: "afterEvaluate" }) as Record<string, unknown>;
          ctx.print = (...a: unknown[]): void => { out += a.map(String).join(" ") + "\n"; };
          vm.runInContext("delete globalThis.Intl; delete globalThis.TextEncoder; delete Promise.prototype[Symbol.toStringTag]; var __hbcNodeQ = []; globalThis.setTimeout = function (f) { __hbcNodeQ.push(f); return __hbcNodeQ.length; }; globalThis.setImmediate = globalThis.setTimeout;", ctx);
          try {
            return runIt();
          } finally {
            if (tz === undefined) delete process.env.TZ;
            else process.env.TZ = tz;
          }
          function runIt(): HermesRunResult {
          try {
            script.runInContext(ctx, { timeout: timeoutMs });
            while (vm.runInContext("__hbcNodeQ.length", ctx) as number > 0) vm.runInContext("__hbcNodeQ.shift()()", ctx, { timeout: timeoutMs });
          } catch (e) {
            if ((e as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return result(out, "", null, true);
            const err = e as { name?: string; message?: string };
            return result(out, `Uncaught ${String(err.name)}: ${String(err.message)}\n`, 1, false);
          }
          return result(out, "", 0, false);
          }
        },
      };
    },
  };
  return self;
}
