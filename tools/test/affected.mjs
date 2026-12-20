#!/usr/bin/env node
// `npm run test:affected [base]` -- run only the tests that can be affected by the
// changes since <base> (default main): committed diff, working-tree edits, and untracked
// files. Conservative: anything it cannot map falls back to the full gate (`npm test`).
//
// Mapping: static import graph over src/ tests/ tools/ ui/ (import/export-from/import()/
// require, relative specifiers only) plus "path mentions" -- a repo-relative path written
// in a file's text (e.g. a test that spawns src/cli/main.ts) counts as a dependency, so a
// CLI change maps to every test that runs the CLI; `join(root, "src", "cli.ts")`-style segment runs
// and relative literals count too. Named imports through a pure re-export facade are name-level
// edges (see docs/TESTING.md). A test is affected if its transitive
// closure contains a changed file, or its basename contains a changed module's basename.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { GATE_GLOBS } from "./gate-globs.mjs";

const SRC_EXT = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/;
const IS_TEST = /^tests\/(?!fixtures\/|support\/|golden\/).*\.test\.ts$/;
// Gate tiers a plain `npm test` runs, derived from the list tools/run-tests.mjs uses (tests/sweep and
// non-consistency tests/fuzz are not gate, so affected-mapping does not run them either).
export { GATE_GLOBS };
const globRe = (g) => g.split("/").map((s) => (s === "**" ? "\0" : s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))).join("/").replace(/\0\//g, "(?:.*/)?");
const GATE_TEST = new RegExp(`^(?:${GATE_GLOBS.map(globRe).join("|")})$`);
// Changes to any of these affect how every test runs: no mapping attempted.
const ALWAYS_FULL = [
  /^package(?:-lock)?\.json$/, /^tsconfig[^/]*\.json$/, /^tools\/run-tests\.mjs$/, /^tools\/test\//,
  /^tests\/support\//, /^\.github\//, /^\.gitignore$/, /^\.gitattributes$/, /^tests\/golden\//,
];

export function importsOf(text) {
  const out = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`]([^"'`\n]+)["'`]/g;
  for (let m; (m = re.exec(text)); ) out.push(m[1]);
  return out.filter((s) => s.startsWith("."));
}
const KNOWN_EXT = [".ts", ".mjs", ".js", ".tsx"];
const dirCache = new WeakMap(); // knownPaths -> Set<dir> (every ancestor directory at depth >= 2, e.g. tests/fixtures)
function dirsOf(knownPaths) {
  let d = dirCache.get(knownPaths);
  if (!d) {
    d = new Set();
    for (const p of knownPaths) for (let i = p.indexOf("/"), j; (j = p.indexOf("/", i + 1)) > 0; i = j) d.add(p.slice(0, j));
    dirCache.set(knownPaths, d);
  }
  return d;
}
/** Adds the known file `p` points at; with `dirOk`, a known directory (depth >= 2) adds the marker `dir/`
 * (the mentioning file depends on every file under it). Returns whether anything matched. */
function addKnown(out, p, knownPaths, dirOk = false) {
  p = p.replace(/\/+$/, "");
  if (knownPaths.has(p)) { out.add(p); return true; }
  for (const ext of KNOWN_EXT) if (knownPaths.has(p + ext)) { out.add(p + ext); return true; }
  if (dirOk && dirsOf(knownPaths).has(p)) { out.add(p + "/"); return true; }
  return false;
}
const isKnown = (p, knownPaths) => addKnown(new Set(), p, knownPaths, true);
// String-literal runs: `"a", "b", "c"` (the arguments of join/resolve), one literal is a run of length 1.
const LIT = "(?:\"[^\"\\n]*\"|'[^'\\n]*'|`[^`$\\n]*`)";
const RUN = new RegExp(String.raw`${LIT}(?:\s*,\s*${LIT})*`, "g");
/** Repo-relative paths a file's text points at: literal `src/x.ts` text, and path-building forms --
 * `join(root, "src", "cli.ts")`, `resolve(here, "..", "..", "src", "x.ts")`, `"../../src/x.ts"`,
 * `new URL("../src/cli.ts", import.meta.url)` -- (string-literal segment sequences, taken both
 * repo-relative with leading ./ ../ dropped and relative to `from`'s directory). */
export function mentionsIn(text, knownPaths, from = "") {
  const out = new Set();
  const re = /(?:^|[^\w./-]|\}\/)((?:src|tools|ui|tests|docs|skills|third_party)\/[\w./@-]+)/g; // `}/`: `${root}/src/x.ts`
  for (let m; (m = re.exec(text)); ) addKnown(out, m[1].replace(/[.,;:]+$/, ""), knownPaths, true);
  for (let m; (m = RUN.exec(text)); ) {
    const segs = [...m[0].matchAll(new RegExp(LIT, "g"))].map((x) => x[0].slice(1, -1));
    // every contiguous sub-run (bounded): `join(root, "src", "cli.ts")`, `[cli, "../src/cli.ts", "deps"]`
    for (let i = 0; i < segs.length; i++) {
      for (let j = i + 1; j <= Math.min(segs.length, i + 10); j++) {
        if (segs[j - 1] === "" || /\s/.test(segs[j - 1])) break;
        const joined = segs.slice(i, j).join("/");
        const rel = posix.normalize(joined);
        if (rel.startsWith("/")) continue;
        // a directory counts only when the run does not continue into a known path below it
        // (`join(root, "tests", "fixtures", "data")` is tests/fixtures/data, not tests/fixtures)
        const longer = j < segs.length && segs[j] !== "" && !/\s/.test(segs[j]) ? `${joined}/${segs[j]}` : null;
        const relA = rel.replace(/^(?:\.\.?\/)+/, "");
        addKnown(out, relA, knownPaths, !(longer && isKnown(posix.normalize(longer).replace(/^(?:\.\.?\/)+/, ""), knownPaths)));
        if (from) {
          const relB = posix.normalize(posix.join(posix.dirname(from), joined));
          addKnown(out, relB, knownPaths, !(longer && isKnown(posix.normalize(posix.join(posix.dirname(from), longer)), knownPaths)));
        }
      }
    }
  }
  return out;
}
/** `text` with // and /* *\/ comments blanked (newlines kept). Respects '/" strings, template literals
 * (incl. nested ${...}) and regex literals (a `/` after an operator/open bracket/keyword). */
export function blankComments(text, blankStrings = false) {
  const keep = (t) => (blankStrings ? t.replace(/[^\n]/g, " ") : t);
  let out = ""; let i = 0; const n = text.length; const braces = []; // braces: stack of template-depth markers
  let lastSig = ""; // last significant char (for regex-vs-divide)
  const REGEX_PREV = /[(,=:[!&|?{};+\-*%<>~^]/;
  const tpl = () => { // inside a template literal body, from after the opening ` or after a closing }
    while (i < n) {
      const c = text[i];
      if (c === "\\") { out += keep(text.slice(i, i + 2)); i += 2; continue; }
      if (c === "`") { out += c; i++; lastSig = "`"; return; }
      if (c === "$" && text[i + 1] === "{") { out += "${"; i += 2; braces.push(true); return; }
      out += keep(c); i++;
    }
  };
  while (i < n) {
    const c = text[i], d = text[i + 1];
    if (c === "/" && d === "/") { while (i < n && text[i] !== "\n") { out += " "; i++; } continue; }
    if (c === "/" && d === "*") {
      const e = text.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2;
      for (; i < end; i++) out += text[i] === "\n" ? "\n" : " ";
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; while (j < n && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      out += c + keep(text.slice(i + 1, j)) + text.slice(j, j + 1); i = j + 1; lastSig = c; continue;
    }
    if (c === "`") { out += c; i++; tpl(); continue; }
    if (c === "{") { braces.push(false); out += c; i++; lastSig = c; continue; }
    if (c === "}") {
      const t = braces.pop(); out += c; i++; lastSig = c;
      if (t) tpl();
      continue;
    }
    if (c === "/" && (lastSig === "" || REGEX_PREV.test(lastSig) || /\b(?:return|typeof|case|in|of)\s*$/.test(out.slice(-8)))) {
      let j = i + 1, cls = false;
      while (j < n && text[j] !== "\n" && (cls || text[j] !== "/")) {
        if (text[j] === "\\") j++; else if (text[j] === "[") cls = true; else if (text[j] === "]") cls = false;
        j++;
      }
      out += "/" + keep(text.slice(i + 1, j)) + text.slice(j, j + 1); i = j + 1; lastSig = "/"; continue;
    }
    out += c; i++; if (!/\s/.test(c)) lastSig = c;
  }
  return out;
}
/** Whether a module has a top-level statement that is not a declaration/import/export (an expression
 * statement, `if`, a loop, an assignment: a registry fill, a global patch). Conservative: anything it
 * cannot classify counts as an effect. Comments and string/template/regex bodies are blanked first. */
export function hasTopLevelEffects(text) {
  const code = blankComments(text, true);
  const OK = /^(?:(?:import|export|const|let|var|function|async|class|abstract|type|interface|enum|declare|namespace)\b|#!|["'`;}\])])/;
  const CONT_END = /[,([{=+\-*/?:&|<>.!%^~]$/;
  const CONT_START = /^(?:[.?:+\-*/%&|^=<>,]|=>)/;
  let depth = 0; let prev = "";
  for (const line of code.split("\n")) {
    const t = line.trim();
    if (depth === 0 && t && !CONT_END.test(prev) && !CONT_START.test(t) && !OK.test(t)) return true;
    for (const ch of line) { if (ch === "(" || ch === "[" || ch === "{") depth++; else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1); }
    if (t) prev = t;
  }
  return false;
}
function resolveSpec(from, spec, known) {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const cands = [base, base.replace(/\.(m?)js$/, ".$1ts"), base.replace(/\.js$/, ".tsx"), `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`];
  return cands.find((c) => known.has(c)) ?? null;
}

// ---- Re-export facades (name-level edges) ----
// A *pure facade* is a file whose code is only `export {…} from "x"` / `export * from "x"` /
// `export * as n from "x"` statements. `import { a } from "<facade>"` then depends on the facade
// itself (its export list) plus only the module(s) that DEFINE `a`, not on everything the facade
// re-exports. Anything else -- default/namespace/side-effect/dynamic imports, a name the tool cannot
// resolve statically, a facade with any local code -- keeps the whole-module edge.
const REEXPORT = /\bexport\s+(?:type\s+)?(?:\{([^}]*)\}|\*(?:\s+as\s+([\w$]+))?)\s*from\s*["']([^"'\n]+)["']\s*;?/g;
function nameList(body) { // "a, type b as c" -> [[imported, exported]]
  return body.split(",").map((x) => x.trim().replace(/^type\s+/, "")).filter(Boolean)
    .map((x) => { const m = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(x); return m ? [m[1], m[2] ?? m[1]] : null; });
}
function exportInfo(text) {
  const code = blankComments(text);
  const re = [];
  for (const m of code.matchAll(REEXPORT)) re.push({ spec: m[3], names: m[1] !== undefined ? nameList(m[1]) : null, ns: m[2] ?? null });
  const pure = re.length > 0 && code.replace(REEXPORT, "").trim() === "";
  let local = new Set(); // names this file defines itself (null = cannot tell)
  if (/\bexport\s+(?:const|let|var)\s*[{[]/.test(code)) local = null;
  else {
    for (const m of code.matchAll(/\bexport\s+(?:declare\s+)?(?:default\b|(?:async\s+)?function\s*\*?\s*([\w$]+)|(?:abstract\s+)?class\s+([\w$]+)|(?:const\s+)?enum\s+([\w$]+)|(?:const|let|var)\s+([\w$]+(?:\s*(?::[^=,;]*)?=?[^,;]*,\s*[\w$]+)*)|(?:type|interface|namespace)\s+([\w$]+))/g)) {
      if (m[0].endsWith("default")) local.add("default");
      if (m[4]) for (const v of m[4].split(",")) { const n = /^\s*([\w$]+)/.exec(v); if (n) local.add(n[1]); }
      for (const n of [m[1], m[2], m[3], m[5]]) if (n) local.add(n);
    }
    for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/g)) for (const p of nameList(m[1])) { if (!p) { local = null; break; } local.add(p[1]); }
  }
  return { pure, re, local };
}
// Reviewed modules whose top-level statements touch only module-local state, so evaluating them
// as a facade sibling cannot change what another module's binding does. Re-review on edit.
const LOCAL_EFFECTS = new Set([
  "src/passes/timing.ts", // `if (enabled) process.on("exit", <print own totals>)`: stderr report only
  "src/native/dex-code.ts", // `def(...)` fills this module's own opcode table
]);
function makeResolver(files, known) {
  const infos = new Map();
  const info = (f) => { if (!infos.has(f)) { const t = files.get(f); infos.set(f, typeof t === "string" ? exportInfo(t) : null); } return infos.get(f); };
  // a facade's re-exports are all EVALUATED on import: name-level edges are sound only if no module
  // behind it (transitively, through any import) has a top-level side effect
  const effects = new Map(); const pureCache = new Map();
  const hasFx = (f) => { if (!effects.has(f)) { const t = files.get(f); effects.set(f, !LOCAL_EFFECTS.has(f) && (typeof t !== "string" || hasTopLevelEffects(t))); } return effects.get(f); };
  const isPure = (F) => {
    if (pureCache.has(F)) return pureCache.get(F);
    let ok = !!info(F)?.pure;
    const seen = new Set([F]); const stack = [F];
    while (ok && stack.length) {
      const f = stack.pop();
      if (f !== F && hasFx(f)) { ok = false; break; }
      for (const s of importsOf(files.get(f) ?? "")) { const t = resolveSpec(f, s, known); if (t && !seen.has(t)) { seen.add(t); stack.push(t); } }
    }
    pureCache.set(F, ok);
    return ok;
  };
  // exported names of f, or null when not statically resolvable
  const names = (f, seen = new Set()) => {
    const i = info(f); if (!i || i.local === null || seen.has(f)) return null; seen.add(f);
    const out = new Set(i.local);
    for (const r of i.re) {
      if (r.ns) { out.add(r.ns); continue; }
      if (r.names) { for (const p of r.names) { if (!p) return null; out.add(p[1]); } continue; }
      const t = resolveSpec(f, r.spec, known); const sub = t && names(t, seen); if (!sub) return null;
      for (const n of sub) if (n !== "default") out.add(n);
    }
    return out;
  };
  // the files that define export `name` of pure facade F (null = fall back to whole module)
  const defining = (F, name, depth = 0) => {
    const i = info(F); if (!i || !isPure(F) || depth > 8) return null;
    const out = new Set(); let explicit = false;
    for (const r of i.re) {
      const t = resolveSpec(F, r.spec, known); if (!t) return null;
      if (r.ns) { if (r.ns === name) { out.add(t); explicit = true; } continue; }
      if (!r.names) continue;
      for (const p of r.names) {
        if (!p) return null;
        if (p[1] !== name) continue;
        explicit = true;
        const sub = isPure(t) ? defining(t, p[0], depth + 1) : new Set([t]);
        if (!sub) return null; for (const x of sub) out.add(x);
      }
    }
    if (explicit) return out;
    for (const r of i.re) {
      if (r.ns || r.names) continue;
      const t = resolveSpec(F, r.spec, known); const n = t && names(t); if (!n) return null;
      if (!n.has(name) || name === "default") continue;
      const sub = isPure(t) ? defining(t, name, depth + 1) : new Set([t]);
      if (!sub) return null; for (const x of sub) out.add(x);
    }
    return out.size ? out : null;
  };
  return { isFacade: isPure, defining };
}
/** spec -> Set<imported names> for specs that a file ONLY uses as `import {…} from` / `export {…} from`
 * (every occurrence named; any default/namespace/side-effect/dynamic/require/`export *` use drops it). */
export function namedImportsOf(text) {
  const code = blankComments(text);
  const all = new Map(); for (const s of importsOf(code)) all.set(s, (all.get(s) ?? 0) + 1);
  const named = new Map(); const count = new Map();
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"'\n]+)["']/g)) {
    const ps = nameList(m[1]); const set = named.get(m[2]) ?? new Set(); named.set(m[2], set);
    count.set(m[2], (count.get(m[2]) ?? 0) + 1);
    for (const p of ps) set.add(p ? p[0] : "\0bad");
  }
  for (const [s, n] of [...named]) if (all.get(s) !== count.get(s) || n.has("\0bad")) named.delete(s);
  return named;
}

const graphCache = new WeakMap(); // files Map -> Map<optsKey, graph>
/** The dependency graph and every test's transitive closure (cached per files Map and options:
 * do not mutate a files Map after passing it here). */
export function graph(files, opts = {}) {
  const key = `${!!opts.fast}/${opts.facades !== false}`;
  let byOpts = graphCache.get(files); if (!byOpts) graphCache.set(files, (byOpts = new Map()));
  if (byOpts.has(key)) return byOpts.get(key);
  const known = new Set(files.keys());
  // opts.facades === false: old whole-module edges through re-export facades (cross-check baseline).
  const deps = new Map(); // file -> Set<dep>
  const shallow = new Map(); // file -> Set<facade> it uses by name only (facade text, not its re-exports)
  const res = makeResolver(files, known);
  for (const [f, text] of files) {
    if (text === null || !(SRC_EXT.test(f) || f.endsWith(".sh"))) continue;
    const d = new Set(); const sh = new Set(); const imported = new Set();
    const named = opts.facades === false ? new Map() : namedImportsOf(text);
    for (const s of importsOf(text)) {
      const r = resolveSpec(f, s, known); if (!r) continue;
      const ns = named.get(s);
      imported.add(r);
      if (ns && res.isFacade(r)) {
        const defs = [...ns].map((n) => res.defining(r, n));
        if (defs.every(Boolean)) {
          sh.add(r); for (const x of defs) for (const y of x) d.add(y);
          // the specifier text used elsewhere too (e.g. a `new URL(...)` of the facade): keep that mention edge
          if (text.split(s).length - 1 > importsOf(text).filter((x) => x === s).length) imported.delete(r);
          continue;
        }
      }
      d.add(r);
    }
    if (sh.size) shallow.set(f, sh);
    const fromSrc = !/\.test\.ts$/.test(f); // prose/comment mentions in non-test files are noise: only code-file mentions link
    const helper = fromSrc && f.startsWith("tests/"); // test helpers (tests/**, non-test) read fixtures: data and directory mentions link too
    // an import specifier is also a string literal: its target is already an (import) edge above
    for (const p of mentionsIn(fromSrc && SRC_EXT.test(f) ? blankComments(text) : text, known, f)) if (p !== f && !imported.has(p) && (!fromSrc || helper || SRC_EXT.test(p) || p.endsWith(".sh")) && !(opts.fast && p.startsWith('src/'))) d.add(p);
    deps.set(f, d);
  }
  const tests = [...known].filter((f) => IS_TEST.test(f));
  const closure = (t) => {
    const seen = new Set([t]); const stack = [t];
    const leaves = new Set();
    while (stack.length) {
      const f = stack.pop();
      for (const d of deps.get(f) ?? []) if (!seen.has(d)) { seen.add(d); if (!IS_TEST.test(d)) stack.push(d); }
      for (const d of shallow.get(f) ?? []) leaves.add(d);
    }
    for (const l of leaves) seen.add(l);
    return seen;
  };
  const closures = new Map(tests.map((t) => [t, closure(t)]));
  const g = { known, tests, closures, closure, deps, isFacade: res.isFacade };
  byOpts.set(key, g);
  return g;
}

/** files: Map<repoRelPath, text|null>. Returns { full: string|null, tests: string[] } */
export function computeAffected(changed, files, opts = {}) {
  // opts.fast: ignore path-mention edges into src/ (tests that spawn the CLI are then only
  // selected by direct import / name match). Faster, less safe; default is conservative.
  for (const c of changed) {
    const hit = ALWAYS_FULL.find((r) => r.test(c));
    if (hit) return { full: `${c} affects every test run`, tests: [] };
  }
  const { known, tests, closures } = graph(files, opts);
  const hits = new Set();
  // f itself, or any directory above it that a test lists (`dir/` markers)
  const mentionedBy = (f) => {
    const keys = [f]; for (let i = f.indexOf("/"); i >= 0; i = f.indexOf("/", i + 1)) keys.push(f.slice(0, i + 1));
    return tests.filter((t) => { const cl = closures.get(t); return keys.some((k) => cl.has(k)); });
  };
  const prose = (c) => /^docs\//.test(c) || /^(?:README|CONTRIBUTING|CLAUDE|SPEC|LICENSE)/.test(c);
  for (const c of changed) {
    if (IS_TEST.test(c)) { if (known.has(c)) hits.add(c); continue; }
    if (!/^(?:src|tools|tests|docs|ui|skills|third_party)\//.test(c) && !prose(c)) return { full: `${c}: unknown location`, tests: [] };
    // deleted/renamed: a dependent may read it through a directory listing or a computed path
    if (!known.has(c)) { if (prose(c)) continue; return { full: `${c}: deleted/renamed; cannot map`, tests: [] }; }
    const direct = mentionedBy(c);
    for (const t of direct) hits.add(t);
    const stem = posix.basename(c).replace(/\.[^.]+$/, "");
    let named = 0;
    if (stem.length >= 4 && stem !== "index") for (const t of tests) if (posix.basename(t).includes(stem)) { hits.add(t); named++; }
    // nothing maps to it (any location but prose): never zero tests, run everything
    if (direct.length === 0 && named === 0 && !prose(c)) return { full: `${c}: no test depends on it (cannot map)`, tests: [] };
    if (/^docs\//.test(c)) for (const t of tests) if (t.startsWith("tests/gate/docs/")) hits.add(t);
  }
  return { full: null, tests: [...hits].filter((t) => GATE_TEST.test(t)).sort() };
}

function gitLines(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter(Boolean);
}
export function collect(cwd, base) {
  const changed = new Set([
    ...gitLines(cwd, ["diff", "--name-only", "--no-renames", `${base}...HEAD`]),
    ...gitLines(cwd, ["diff", "--name-only", "--no-renames", "HEAD"]),
    ...gitLines(cwd, ["ls-files", "-o", "--exclude-standard"]),
  ]);
  const paths = new Set([...gitLines(cwd, ["ls-files"]), ...gitLines(cwd, ["ls-files", "-o", "--exclude-standard"])]);
  const files = new Map();
  for (const p of paths) {
    if (/^(?:node_modules|dist)\//.test(p) || !existsSync(join(cwd, p))) continue;
    const scan = /^(?:src|tests|tools|ui)\//.test(p) && (SRC_EXT.test(p) || p.endsWith(".sh")) && !/^tests\/fixtures\/bundles\//.test(p);
    files.set(p, scan ? readFileSync(join(cwd, p), "utf8") : null);
  }
  return { changed: [...changed].sort(), files };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const base = args.find((a) => !a.startsWith("--")) ?? "main";
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const { changed, files } = collect(root, base);
  const r = computeAffected(changed, files, { fast: args.includes("--fast") });
  console.log(`changed vs ${base}: ${changed.length} file(s)`);
  if (changed.length === 0) { console.log("nothing changed; nothing to run"); process.exit(0); }
  if (r.full) {
    console.log(`FULL GATE: ${r.full}`);
    if (dry) process.exit(0);
    process.exit(spawnSync(process.execPath, [join(root, "tools/run-tests.mjs")], { stdio: "inherit", cwd: root }).status ?? 1);
  }
  console.log(`${r.tests.length} affected test file(s)`);
  for (const t of r.tests) console.log("  " + t);
  if (dry || r.tests.length === 0) process.exit(0);
  process.exit(spawnSync(process.execPath, [join(root, "tools/run-tests.mjs"), ...r.tests], { stdio: "inherit", cwd: root }).status ?? 1);
}
