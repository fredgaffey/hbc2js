// Reader for tests/gate/passes/pass-order.expected, the reviewed pass order
// (one line per registered pass; see the file's header). Test-side only:
// nothing under src/ reads it, so it cannot change decompiler output. The
// registry stays the runtime source; this file is the independent second
// record that tests/gate/passes/pass-order.test.ts checks it against.
//
// Merging an old branch that still has pasted order lists (the arrays removed
// by the pass-order refactor): take main's side of every conflicted pasted
// list/array, then add ONE line for the new pass to pass-order.expected at its
// run position (plus a 00-LADDER.md bullet). Nothing else needs touching.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./paths.ts";

export const PASS_ORDER_FILE = "tests/gate/passes/pass-order.expected";

export interface ExpectedPass {
  readonly stage: "A" | "B";
  readonly name: string;
  readonly optIn: boolean;
  readonly rerunOf?: string;
  /** 1-based line in the expected file, for failure messages. */
  readonly line: number;
}

export interface PassOrderFile {
  readonly passes: readonly ExpectedPass[];
  readonly unregistered: ReadonlySet<string>;
}

/** The canonical one-line rendering, shared by the file and `formatPass`. */
export function formatPass(p: { stage: string; name: string; optIn?: boolean; rerunOf?: string }): string {
  return [p.stage, p.name, p.optIn === true ? "opt-in" : "", p.rerunOf !== undefined ? `rerun-of=${p.rerunOf}` : ""].filter((s) => s.length > 0).join(" ");
}

/** Parses and validates the file's text; throws naming the offending line. */
export function parsePassOrder(text: string): PassOrderFile {
  const passes: ExpectedPass[] = [];
  const unregistered = new Set<string>();
  const seen = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  const fail = (line: number, msg: string): never => {
    throw new Error(`${PASS_ORDER_FILE}:${line}: ${msg}`);
  };
  lines.forEach((raw, i) => {
    const line = i + 1;
    const t = raw.trim();
    if (t === "" || t.startsWith("#")) return;
    const [head, name, ...flags] = t.split(/\s+/);
    if (name === undefined) fail(line, `expected "<stage> <name>" or "unregistered <dir>", got "${t}"`);
    if (seen.has(name!)) fail(line, `"${name}" already listed at line ${seen.get(name!)}`);
    seen.set(name!, line);
    if (head === "unregistered") {
      if (flags.length > 0) fail(line, `"unregistered" takes one directory name, got "${t}"`);
      unregistered.add(name!);
      return;
    }
    if (head !== "A" && head !== "B") fail(line, `stage must be A or B (or "unregistered"), got "${head}"`);
    if (head === "A" && passes.some((p) => p.stage === "B")) fail(line, `stage-A pass "${name}" after a stage-B pass; all A lines come first`);
    let optIn = false;
    let rerunOf: string | undefined;
    for (const f of flags) {
      if (f === "opt-in" && !optIn) optIn = true;
      else if (f.startsWith("rerun-of=") && rerunOf === undefined) {
        rerunOf = f.slice("rerun-of=".length);
        if (!passes.some((p) => p.name === rerunOf)) fail(line, `rerun-of=${rerunOf}: no earlier pass line named "${rerunOf}"`);
      } else fail(line, `unknown or repeated flag "${f}" (allowed: opt-in, rerun-of=<pass>)`);
    }
    passes.push({ stage: head as "A" | "B", name: name!, optIn, ...(rerunOf !== undefined ? { rerunOf } : {}), line });
  });
  return { passes, unregistered };
}

let cached: PassOrderFile | undefined;
function load(): PassOrderFile {
  cached ??= parsePassOrder(readFileSync(join(repoRoot(), PASS_ORDER_FILE), "utf8"));
  return cached;
}

/** The reviewed run order (parsed, validated, cached). */
export function expectedOrder(): readonly ExpectedPass[] {
  return load().passes;
}

/** Pass directories that exist under src/passes but are deliberately unregistered. */
export function unregisteredDirs(): ReadonlySet<string> {
  return load().unregistered;
}

/**
 * Compares the registry's rendered lines with the file's, and returns one
 * sentence naming the single line to add, remove, change or move (with its
 * neighbours), or undefined when they agree. Never prints the whole list.
 */
export function describeOrderMismatch(actual: readonly string[], expected: readonly ExpectedPass[]): string | undefined {
  const exp = expected.map(formatPass);
  const nameOf = (l: string): string => l.split(" ")[1]!;
  const around = (xs: readonly string[], i: number): string => `between ${i > 0 ? `"${xs[i - 1]}"` : "the start"} and ${i + 1 < xs.length ? `"${xs[i + 1]}"` : "the end"}`;
  const where = (i: number): string => (i > 0 ? `after "${actual[i - 1]}"` : "as the first pass line");
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i]!;
    if (exp.includes(a)) continue;
    const sameName = expected.find((p) => p.name === nameOf(a));
    if (sameName !== undefined) return `registry has "${a}" but ${PASS_ORDER_FILE}:${sameName.line} says "${formatPass(sameName)}"; change that line to "${a}".`;
    return `registry has "${a}" ${around(actual, i)}; add that line to ${PASS_ORDER_FILE} (${where(i)}).`;
  }
  for (const p of expected) {
    const l = formatPass(p);
    if (!actual.includes(l)) return `${PASS_ORDER_FILE}:${p.line} lists "${l}" but the registry has no such pass; remove that line (or register the pass).`;
  }
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] === exp[i]) continue;
    const a = actual[i]!;
    const at = expected[exp.indexOf(a)]!;
    return `registry has "${a}" ${around(actual, i)}, but ${PASS_ORDER_FILE}:${at.line} has it ${around(exp, exp.indexOf(a))}; move that line (${where(i)}) if the reorder is intended, else restore the registry order.`;
  }
  return undefined;
}
