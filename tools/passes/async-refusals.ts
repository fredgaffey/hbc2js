// tools/passes/async-refusals.ts -- classify a bundle's async-recovery
// candidates by refusal reason (docs/specs/passes/25-yield-async-recovery.md
// section 4, R-A0..R-A6), plus a coarse identifier-free shape of the called
// value for every `driver-name` refusal.
//
//   node --max-old-space-size=8192 tools/passes/async-refusals.ts <bundle.hbc>...
//
// Output is aggregate only (counts per reason/shape); it never prints a
// bundle-derived identifier, so it is safe to quote in docs.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { Expr, Stmt } from "../../src/emit/ast.ts";
import { asyncRecovery } from "../../src/passes/async-recovery/index.ts";
import { recover } from "../../src/passes/async-recovery/recover.ts";
import { splitProject } from "../../src/split/index.ts";

function calleeShape(fn: Stmt & { k: "func" }): string {
  const ret = [...fn.body].reverse().find((s) => s.k === "return");
  const arg = ret?.k === "return" ? ret.arg : null;
  if (arg === null || arg === undefined) return "no-return";
  const c = arg.k === "call" ? arg.callee : null;
  const kind = (e: Expr | null): string => (e === null ? `ret:${arg.k}` : e.k === "ident" ? (e.name.startsWith("__hbc_") ? e.name : "ident") : e.k === "member" ? `member.${kind(e.obj as Expr)}` : e.k);
  return `${kind(c)}/args=${arg.k === "call" ? arg.args.length : "-"}/gen=${fn.body.some((s) => s.k === "func" && s.generator === true)}`;
}

export function measure(bytes: Uint8Array, moduleName: string): Map<string, number> {
  const counts = new Map<string, number>();
  const seen = new Map<Stmt, string>();
  const spy = asyncRecovery as unknown as { match: typeof asyncRecovery.match };
  const original = spy.match;
  spy.match = (list, ctx) => {
    if (ctx.fnBody !== undefined && list === ctx.fnBody) {
      for (const s of list) {
        if (s.k !== "func") continue;
        const r = recover(s);
        if (r.ok) seen.set(s, "RECOVERED");
        else if (r.reason !== "no-async-site") seen.set(s, r.reason === "driver-name" ? `driver-name ${calleeShape(s)}` : r.reason);
      }
    }
    return original(list, ctx);
  };
  try {
    splitProject(bytes, { moduleName, passes: {} });
  } finally {
    spy.match = original;
  }
  for (const v of seen.values()) counts.set(v, (counts.get(v) ?? 0) + 1);
  return counts;
}

const print = (counts: Map<string, number>): void => {
  for (const [k, n] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(5)}  ${k}`);
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  // `--sum` aggregates over every path (the construct corpus) instead of
  // printing one table per bundle.
  const args = process.argv.slice(2);
  const sum = args.includes("--sum");
  const total = new Map<string, number>();
  for (const p of args.filter((a) => a !== "--sum")) {
    const counts = measure(new Uint8Array(readFileSync(p)), basename(p));
    if (!sum) {
      console.log(`== ${basename(p)}`);
      print(counts);
    } else for (const [k, n] of counts) total.set(k, (total.get(k) ?? 0) + n);
  }
  if (sum) print(total);
}
