// S1 of the CLI split (design split-cli-device.md §3): the import layering of src/cli/** and the
// stdout/stderr/exit ownership ratchet of spec 00 §6.3, checked statically.
//   - src/cli.ts imports only ./cli/index.ts.
//   - a command (src/cli/commands/*) never imports another command, index.ts or table.ts;
//   - shared/*, usage.ts and flags.ts import no command and nothing from index.ts or table.ts;
//   - no src/ module outside src/cli.ts and src/cli/** imports src/cli/** (library never depends on the CLI);
//   - src/cli/** has no top-level side effects (only imports and declarations), so tests can import it.
// Ratchet: `process.exitCode =` only in index/table (+ baseline), `process.exit(` total under src/cli/**
// shrink-only, and stdout/stderr writers / exiters outside the CLI limited to today's baseline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { repoRoot } from "../../support/paths.ts";

const ROOT = repoRoot();
const { importsOf } = (await import(pathToFileURL(join(ROOT, "tools", "test", "affected.mjs")).href)) as {
  importsOf: (text: string) => string[];
};

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".ts")) out.push(relative(ROOT, p).split(sep).join("/"));
  }
  return out.sort();
}
const SRC = walk(join(ROOT, "src"));
const text = (f: string): string => readFileSync(join(ROOT, f), "utf8");
const isCli = (f: string): boolean => f === "src/cli.ts" || f.startsWith("src/cli/");
const CLI = SRC.filter(isCli);
const resolveImports = (f: string): string[] =>
  importsOf(text(f)).map((spec) => posix.normalize(posix.join(posix.dirname(f), spec)));

const isCommand = (f: string): boolean => f.startsWith("src/cli/commands/");
const isDispatch = (f: string): boolean => f === "src/cli/index.ts" || f === "src/cli/table.ts";
const isLeaf = (f: string): boolean => f.startsWith("src/cli/shared/") || f === "src/cli/usage.ts" || f === "src/cli/flags.ts";

test("src/cli.ts is the shim: it imports only ./cli/index.ts", () => {
  assert.deepEqual(resolveImports("src/cli.ts"), ["src/cli/index.ts"]);
});

test("a command never imports another command, index.ts or table.ts; shared/usage/flags import no command or dispatch", () => {
  const bad: string[] = [];
  for (const f of CLI) {
    for (const dep of resolveImports(f)) {
      if (isCommand(f) && (isCommand(dep) || isDispatch(dep))) bad.push(`${f} -> ${dep}`);
      if (isLeaf(f) && (isCommand(dep) || isDispatch(dep))) bad.push(`${f} -> ${dep}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("no src/ module outside the CLI imports src/cli.ts or src/cli/**", () => {
  const bad = SRC.filter((f) => !isCli(f)).flatMap((f) => resolveImports(f).filter(isCli).map((d) => `${f} -> ${d}`));
  assert.deepEqual(bad, []);
});

/** First side-effecting node outside a function body, or undefined. */
function sideEffect(node: ts.Node): ts.Node | undefined {
  if (ts.isFunctionLike(node)) return undefined; // bodies run only when called
  if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node) || ts.isAwaitExpression(node)
    || ts.isDeleteExpression(node) || ts.isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    || ts.isPostfixUnaryExpression(node)
    || ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return node;
  return ts.forEachChild(node, sideEffect);
}

test("src/cli/** has no top-level side effects (imports and declarations only; only src/cli.ts calls main())", () => {
  const bad: string[] = [];
  for (const f of CLI.filter((x) => x !== "src/cli.ts")) {
    const sf = ts.createSourceFile(f, text(f), ts.ScriptTarget.Latest, true);
    for (const st of sf.statements) {
      const where = `${f}:${sf.getLineAndCharacterOfPosition(st.getStart()).line + 1}`;
      if (ts.isImportDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isFunctionDeclaration(st)) continue;
      if (ts.isExportDeclaration(st)) continue;
      if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        const hit = st.declarationList.declarations.map((d) => (d.initializer ? sideEffect(d.initializer) : undefined)).find((n) => n);
        if (hit === undefined) continue;
        bad.push(`${where}: side effect in a top-level initializer`);
        continue;
      }
      bad.push(`${where}: top-level ${ts.SyntaxKind[st.kind]}`);
    }
  }
  assert.deepEqual(bad, []);
});

const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;
const EXIT_CODE_ASSIGN = /process\.exitCode\s*=(?!=)/g;
const EXIT_CALL = /process\.exit\(/g;
const STD_WRITE = /process\.(?:stdout|stderr)\.write\b/;

// Shrink-only. `runDecompile`'s `process.exitCode = runMachineDecompile(args)` lands in
// commands/decompile.ts when S3 moves it (design §3); until then it is inside index.ts.
const EXIT_CODE_BASELINE: Readonly<Record<string, number>> = { "src/cli/commands/decompile.ts": 1 };
// Shrink-only: the `process.exit(` call sites under src/cli.ts + src/cli/** at the S1 split (main 6596c9c5).
// 40 -> 41: haiku-fixes-1214 F2/F6 `decompileEntry` exits with the heap re-run child's code (process.exit, as equiv --boot already did).
const EXIT_CALL_TOTAL_BASELINE = 41;
// Existing §6.3 violations outside the CLI (listed, not fixed). Shrink-only.
const OUTSIDE_WRITERS = [
  "src/decompile.ts", "src/device/device.ts", "src/export/index.ts", "src/export/render-pool.ts", "src/export/render-worker.ts",
  "src/harness/child.ts", "src/machine.ts", "src/passes/timing.ts", "src/ui-server/server.ts", "src/util/progress.ts",
  // haiku-fixes-1214 F6: default `log` when the caller passes none ("waiting for heavy slot" line); CL1 can pass it from the CLI.
  "src/util/heavy-lock.ts",
  // haiku-fixes-1214 F2: the one-line "re-running with --max-old-space-size" notice printed before the heap re-exec.
  "src/util/heap-reexec.ts",
];
const OUTSIDE_EXITERS = ["src/device/device.ts", "src/harness/child.ts", "src/mcp/server.ts"];

test("spec 00 §6.3 ownership ratchet: exitCode only in index/table, process.exit( total shrink-only, no new outside writers", () => {
  const exitCodeBad = CLI.filter((f) => !isDispatch(f))
    .map((f) => [f, count(text(f), EXIT_CODE_ASSIGN)] as const)
    .filter(([f, n]) => n > (EXIT_CODE_BASELINE[f] ?? 0));
  assert.deepEqual(exitCodeBad, [], "process.exitCode is assigned by index.ts/table.ts only");
  const exitCalls = CLI.reduce((n, f) => n + count(text(f), EXIT_CALL), 0);
  assert.ok(exitCalls <= EXIT_CALL_TOTAL_BASELINE, `process.exit( sites under src/cli grew: ${exitCalls} > ${EXIT_CALL_TOTAL_BASELINE}`);
  const outside = SRC.filter((f) => !isCli(f));
  assert.deepEqual(outside.filter((f) => STD_WRITE.test(text(f))).filter((f) => !OUTSIDE_WRITERS.includes(f)), [], "new stdout/stderr writer outside src/cli");
  assert.deepEqual(outside.filter((f) => count(text(f), EXIT_CODE_ASSIGN) > 0), [], "process.exitCode assigned outside src/cli");
  assert.deepEqual(outside.filter((f) => count(text(f), EXIT_CALL) > 0).filter((f) => !OUTSIDE_EXITERS.includes(f)), [], "new process.exit( outside src/cli");
});
