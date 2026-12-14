// The import/export specifiers of a TypeScript source, by regex: static
// `import … from`, `export … from`, dynamic `import("…")` and bare
// side-effect `import "…"`. Shared by the import-boundary gates
// (tests/gate/passes/imports.test.ts, tests/gate/emit/lower-no-cycle.test.ts).
export function importsOf(source: string): string[] {
  const out: string[] = [];
  // A braced name list may span lines (`import {\n  a,\n  b,\n} from "…"`).
  for (const m of source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\w$*\s,]*\{[^}]*\}|[^;\n"'{]*?)\s*from\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  return out;
}
