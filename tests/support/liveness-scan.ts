// Source scanners behind tests/gate/passes/liveness-ratchet.test.ts (landing
// LV3 of the liveness plan; prelanding-liveness 4, review-livefix F6). Pure
// string functions, unit-tested on synthetic sources in
// liveness-lv3-1214.test.ts so each spelling they must catch is pinned.

/** Comments blanked (block and line; a `//` inside a string literal is a
 *  known over-strip, harmless for counting imports and calls). */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
}

/** Imports/re-exports of ../ast-{children,walk,sites,uses,defuse}.ts or ../liveness.ts (named, `* as`,
 *  `export ... from`, dynamic), comments stripped. */
export function directImports(src: string): string[] {
  return [...stripComments(src).matchAll(/(?:from|import)\s*\(?\s*"((?:\.\.\/)+(?:passes\/)?(?:ast-children|ast-walk|ast-sites|ast-uses|ast-defuse|liveness)\.ts)"/g)].map((m) => m[1]!);
}

/** Index of the `)` closing the `(` at `open`, or the end of `code`. */
function closeParen(code: string, open: number): number {
  let depth = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === "(") depth++;
    else if (code[k] === ")" && --depth === 0) return k;
  }
  return code.length;
}

/** `regThrowLive` uses whose answer may be read as "dead" (prelanding 5,
 *  review F6). Only a call that is a plain operand of an `if (` / `while (`
 *  condition or of `||` / `&&` (and is itself followed by `)`, `||` or `&&`)
 *  is a positive "live -> refuse" use; everything else counts: `!call`,
 *  `call === false` (any comparison), a ternary, `const t = call` (stored,
 *  negated later), `return call`, and an aliasing import `regThrowLive as x`.
 *  Namespace calls (`A.regThrowLive(`) count like bare ones. Limit: a
 *  positive operand inside a negated group, `!(a && call)`, is not seen. */
export function negThrowLiveUses(src: string): string[] {
  const code = stripComments(src);
  const out: string[] = [];
  for (const m of code.matchAll(/(?:\b\w+\s*\.\s*)?\bregThrowLive\s*\(/g)) {
    const s = m.index!;
    const before = code.slice(0, s).trimEnd();
    if (/\bfunction\s*$/.test(before)) continue; // the definition
    const after = code.slice(closeParen(code, s + m[0].length - 1) + 1).trimStart();
    const positive = /(?:\b(?:if|while)\s*\(|\|\||&&)$/.test(before) && !/!\s*\($/.test(before) && /^(?:\)|\|\||&&)/.test(after);
    if (!positive) out.push(code.slice(s, s + 60).split("\n")[0]!);
  }
  for (const m of code.matchAll(/\bregThrowLive\s+as\s+\w+/g)) out.push(m[0]);
  return out;
}

/** Odd-named rung-private liveness walks (prelanding-liveness 4). */
export const ODD_HELPER_NAMES = ["unreadAfter", "readAfterEnclosingHandler", "tryDA", "rewrittenLater"];

/** Rung-private liveness-shaped helper definitions: `function` declarations
 *  and `const`/`let` arrow or function-expression helpers whose name contains
 *  dead/live, plus the known odd names. Comments stripped. */
export function helperDefs(src: string): string[] {
  const code = stripComments(src);
  const shaped = (n: string): boolean => /dead|Dead|live|Live/.test(n) || ODD_HELPER_NAMES.includes(n);
  const out: string[] = [];
  for (const m of code.matchAll(/\bfunction\s*\*?\s*(\w+)\s*[(<]/g)) if (shaped(m[1]!)) out.push(m[1]!);
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*(?::[^=]*?)?=\s*(?:async\s+)?(?:function\b|(?:<[^>]*>\s*)?\([^)]*\)\s*(?::[^=]*?)?=>|\w+\s*=>)/g)) if (shaped(m[1]!)) out.push(m[1]!);
  return out;
}

/** Legacy liveness names a rung takes from ../ast.ts: named imports
 *  (`as`-renamed too), re-exports through the rung (`export { x } from`),
 *  and members of a namespace import (`import * as A` then `A.x`). */
export function legacyImports(src: string, legacy: readonly string[]): string[] {
  const code = stripComments(src);
  const out: string[] = [];
  for (const m of code.matchAll(/\b(?:import|export)\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"\.\.\/ast\.ts"/g)) {
    for (const raw of m[1]!.split(",")) {
      const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!;
      if (legacy.includes(name)) out.push(name);
    }
  }
  for (const ns of code.matchAll(/\bimport\s*\*\s*as\s+(\w+)\s+from\s*"\.\.\/ast\.ts"/g)) {
    for (const m of code.matchAll(new RegExp(`\\b${ns[1]}\\s*\\.\\s*(\\w+)`, "g"))) if (legacy.includes(m[1]!)) out.push(m[1]!);
  }
  return out;
}
