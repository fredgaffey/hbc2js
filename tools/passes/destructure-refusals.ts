// tools/passes/destructure-refusals.ts -- classify a bundle's array-destructure
// anchors (docs/specs/passes/16-destructure.md §8.3) by refusal shape, and the
// `destructure` check failures by reason.
//
//   node --max-old-space-size=12000 tools/passes/destructure-refusals.ts <bundle.hbc> [--dump <file>]
//
// An *anchor* is a labeled statement whose own body (top level, not a nested
// block) holds `rI = __hbc_iterBegin(...)` -- exactly the statement
// `matchArray` starts from, so enclosing blocks that merely contain a site
// are not counted. Each anchor is reported once: MATCHED if `destructure`
// ever matched a run starting at it, else a coarse shape of the statements
// around the begin. Check failures are split into "parses in context" (a
// context-free parse check) and "really unparseable". Output is aggregate
// only (no bundle identifiers); `--dump` writes printed samples to a file
// for local inspection, never for committing.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { printProgram } from "../../src/emit/print.ts";
import type { Expr, Stmt } from "../../src/emit/ast.ts";
import { parses, parsesInContextOf } from "../../src/passes/ast.ts";
import { destructure } from "../../src/passes/destructure/index.ts";
import { isRegisterName } from "../../src/passes/ast.ts";
import { splitProject } from "../../src/split/index.ts";

const isBegin = (s: Stmt): boolean => s.k === "expr" && s.expr.k === "assign" && s.expr.value.k === "call" && s.expr.value.callee.k === "ident" && s.expr.value.callee.name === "__hbc_iterBegin";

/** Coarse, identifier-free kind of one statement. */
export function stmtKind(s: Stmt): string {
  if (s.k === "expr") {
    const e = s.expr;
    if (e.k === "assign") {
      const t = e.target.k === "ident" ? (e.target.name === "__pc" ? "pc" : isRegisterName(e.target.name) ? "r" : "name") : e.target.k;
      const v = (x: Expr): string => (x.k === "call" ? (x.callee.k === "ident" && x.callee.name.startsWith("__hbc_") ? x.callee.name.slice(6) : "call") : x.k === "ident" ? (isRegisterName(x.name) ? "r" : "name") : x.k);
      return `${t}=${v(e.value)}`;
    }
    return `expr:${e.k}`;
  }
  return s.k;
}

export interface Census { readonly anchors: Map<string, number>; readonly checks: Map<string, number>; readonly samples: string[] }

export function measure(bytes: Uint8Array): Census & { readonly files: ReadonlyMap<string, string> } {
  const seen = new Map<Stmt, string>();
  const text = new Map<Stmt, string>();
  const checks = new Map<string, number>();
  const samples: string[] = [];
  const bump = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);
  const spy = destructure as unknown as { match: typeof destructure.match; check: typeof destructure.check };
  const { match, check } = spy;
  spy.match = (list, ctx) => {
    const m = match(list, ctx);
    if (m !== null) seen.set(list[m.data.startIndex]!, "MATCHED");
    for (let i = 0; i < list.length; i++) {
      const s = list[i]!;
      if (s.k !== "labeled" || seen.has(s)) continue;
      const b = s.body.findIndex(isBegin);
      if (b < 0) continue;
      const pre = s.body.slice(0, b).map(stmtKind).filter((k) => k !== "pc");
      const post = s.body.slice(b + 1, b + 3).map(stmtKind);
      const sib = list.slice(i + 1).findIndex((x) => x.k !== "labeled");
      if (!text.has(s)) text.set(s, printProgram(list.slice(Math.max(0, i - 2), i + 8 + Math.min(sib < 0 ? list.length - i - 1 : sib, 4))).split("\n").slice(0, 220).join("\n"));
      seen.set(s, `pre=[${pre.slice(0, 3).join(",")}${pre.length > 3 ? ",..." : ""}] post=[${post.join(",")}] sibs=${sib < 0 ? list.length - i - 1 : sib}`);
    }
    return m;
  };
  spy.check = (before, after, m) => {
    const r = check(before, after, m);
    if (!r.ok) {
      const why = r.reason === "destructure produced unparseable output" ? (parsesInContextOf(before, after) ? "unparseable: parses in context" : parses(before) ? "unparseable: before parses, after not" : "unparseable: neither parses") : (r.reason ?? "?");
      bump(checks, why);
      if (why.startsWith("unparseable")) samples.push(`== ${why}\n${printProgram(after as Stmt[])}`);
    }
    return r;
  };
  let files: ReadonlyMap<string, string>;
  try {
    files = splitProject(bytes, { moduleName: "bundle", passes: {} }).files;
  } finally {
    spy.match = match;
    spy.check = check;
  }
  const anchors = new Map<string, number>();
  const perShape = new Map<string, number>();
  for (const [s, v] of seen) {
    bump(anchors, v);
    if (v === "MATCHED") continue;
    bump(perShape, v);
    if ((perShape.get(v) ?? 0) <= 3) samples.push(`== anchor ${v}\n${text.get(s) ?? ""}`);
  }
  return { anchors, checks, samples, files };
}

const print = (title: string, counts: Map<string, number>): void => {
  console.log(`== ${title}`);
  for (const [k, n] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(5)}  ${k}`);
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const d = args.indexOf("--dump");
  const r = measure(new Uint8Array(readFileSync(args[0]!)));
  print("anchors", r.anchors);
  print("check failures", r.checks);
  const text = [...r.files.values()].join("\n");
  const count = (re: RegExp): number => (text.match(re) ?? []).length;
  console.log(`== printed: iterBegin ${count(/= __hbc_iterBegin\(/g)} iterNext ${count(/__hbc_iterNext\(/g)} array-patterns ${count(/^\s*\[[^\n=]*\] = /gm)}`);
  if (d >= 0) writeFileSync(args[d + 1]!, r.samples.join("\n\n"));
}
