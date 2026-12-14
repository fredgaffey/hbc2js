// Landing plan boothost BH4: the engine port. `bootTrace` assembles the boot
// source (prelude + bundle), applies the host's run policy (one retry at 3x
// the clock on a kill, bootflake-1213) and parses the trace; an Engine only
// loads that source and runs it. The Hermes VM (source mode, or hermesc +
// `hermes -b`) is the only production adapter and the only one that yields a
// verdict. A Node `vm` stand-in lives in tests/support/node-vm-engine.ts and
// is never imported from src/ (pinned by tests/gate/harness/node-vm-engine.test.ts).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHermes } from "../hermes-vm.ts";
import type { HermesRunResult, HermesVm } from "../hermes-vm.ts";

/** A loaded boot program: run it (more than once, for the retry), then dispose. */
export type EngineProgram =
  | { readonly ok: true; run(timeoutMs: number): HermesRunResult; dispose(): void }
  | { readonly ok: false; readonly why: string };

export interface Engine {
  readonly kind: "hermes" | "node-vm";
  /** Reported as `BootTraceResult.vm`. */
  readonly vm: HermesVm;
  /** The program that parses the assembled source (named in refusals). */
  readonly parserPath: string;
  /** Whether that parser accepts class private members (else the host lowers them). */
  parsesPrivate(): boolean;
  /** `timeoutMs` bounds a compile step, if the engine has one. */
  load(source: string, timeoutMs: number): EngineProgram;
}

export interface HermesEngineOptions {
  /** Compile with this hermesc and run `hermes -b` (spec 33 L2). */
  readonly hermesc?: string;
  readonly memoryLimitMb: number;
  /** Class-syntax support probe (boot-equiv's cached `classSyntaxSupported`). */
  readonly supportsPrivate: (exe: string, kind: "vm" | "hermesc") => boolean;
  /** Short excerpt of compiler output for the refusal reason. */
  readonly excerpt: (s: string) => string;
}

export function hermesEngine(vm: HermesVm, o: HermesEngineOptions): Engine {
  const parserPath = o.hermesc ?? vm.path;
  return {
    kind: "hermes",
    vm,
    parserPath,
    parsesPrivate: () => o.supportsPrivate(parserPath, o.hermesc !== undefined ? "hermesc" : "vm"),
    load(source, timeoutMs) {
      const dir = mkdtempSync(join(tmpdir(), "hbc2js-boot-equiv-"));
      const dispose = (): void => rmSync(dir, { recursive: true, force: true });
      try {
        const file = join(dir, "boot.js");
        writeFileSync(file, source);
        if (o.hermesc === undefined) {
          return { ok: true, dispose, run: (t) => runHermes(vm.path, file, { timeout: t, bytecode: false, quiet: true, memoryLimitMb: o.memoryLimitMb }) };
        }
        const hbc = join(dir, "boot.hbc");
        const c = spawnSync(o.hermesc, ["-w", "-emit-binary", `-out=${hbc}`, file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: Math.max(timeoutMs, 120000) });
        if (c.status !== 0) {
          dispose();
          return { ok: false, why: `hermesc could not compile the prelude+bundle: ${o.excerpt(c.stderr !== "" ? c.stderr : String(c.error ?? c.status))}` };
        }
        return { ok: true, dispose, run: (t) => runHermes(vm.path, hbc, { timeout: t, bytecode: true, memoryLimitMb: o.memoryLimitMb }) };
      } catch (e) {
        dispose();
        throw e;
      }
    },
  };
}
