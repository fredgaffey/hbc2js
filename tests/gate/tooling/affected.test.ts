// tools/test/affected.mjs -- the changed-file -> test mapper behind `npm run test:affected`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../support/paths.ts";

type Files = Map<string, string | null>;
type Opts = { fast?: boolean; facades?: boolean };
const mod = (await import(pathToFileURL(join(repoRoot(), "tools", "test", "affected.mjs")).href)) as {
  computeAffected: (changed: string[], files: Files, opts?: Opts) => { full: string | null; tests: string[] };
  mentionsIn: (text: string, known: Set<string>, from?: string) => Set<string>;
  collect: (cwd: string, base: string) => { changed: string[]; files: Files };
  graph: (files: Files, opts?: Opts) => { deps: Map<string, Set<string>>; isFacade: (f: string) => boolean };
};

const tree = (): Map<string, string | null> => new Map<string, string | null>([
  ["src/a.ts", `export const a = 1;`],
  ["src/b.ts", `import { a } from "./a.ts"; export const b = a;`],
  ["src/c.ts", `export const c = 3;`],
  ["src/lonely.ts", `export const l = 0;`],
  ["src/cli.ts", `import { b } from "./b.ts";`],
  ["tests/gate/x/b.test.ts", `import { b } from "../../../src/b.ts";`],
  ["tests/gate/x/c.test.ts", `import { c } from "../../../src/c.ts";`],
  ["tests/gate/x/spawn.test.ts", `const cli = "src/cli.ts"; // spawns the CLI`],
  ["tests/gate/x/lonely-thing.test.ts", `// name match only`],
  ["tests/gate/docs/d.test.ts", `readFileSync("docs/NOTES.md")`],
  ["tests/support/s.ts", `export {};`],
  ["docs/NOTES.md", null],
  ["README.md", null],
  ["package.json", null],
]);

test("a leaf source change maps to its transitive importers, not unrelated tests", () => {
  const r = mod.computeAffected(["src/a.ts"], tree());
  assert.equal(r.full, null);
  assert.deepEqual(r.tests, ["tests/gate/x/b.test.ts", "tests/gate/x/spawn.test.ts"]);
});
test("--fast drops path-mention (CLI spawn) edges into src", () => {
  assert.deepEqual(mod.computeAffected(["src/a.ts"], tree(), { fast: true }).tests, ["tests/gate/x/b.test.ts"]);
});
test("a changed test maps to itself; name match picks up a sibling test", () => {
  assert.deepEqual(mod.computeAffected(["tests/gate/x/c.test.ts"], tree()).tests, ["tests/gate/x/c.test.ts"]);
  assert.deepEqual(mod.computeAffected(["src/lonely.ts"], tree()).tests, ["tests/gate/x/lonely-thing.test.ts"]);
});
test("docs mapped via path mention", () => {
  assert.deepEqual(mod.computeAffected(["docs/NOTES.md"], tree()).tests, ["tests/gate/docs/d.test.ts"]);
});
test("unmappable changes fall back to the full gate", () => {
  for (const c of ["package.json", "tools/run-tests.mjs", "tests/support/s.ts", "tools/test/affected.mjs", "tsconfig.json", "weird.bin"]) {
    assert.notEqual(mod.computeAffected([c], tree()).full, null, c);
  }
});
test("a src file nobody depends on cannot be mapped -> full gate", () => {
  const t = tree(); t.set("src/orphan.ts", `export {};`);
  assert.notEqual(mod.computeAffected(["src/orphan.ts"], t).full, null);
});
test("README alone needs no tests", () => {
  assert.deepEqual(mod.computeAffected(["README.md"], tree()), { full: null, tests: [] });
});

// ---- split-cli-device T1: path-building CLI spawns are dependencies ----
test("split-cli-device T1: join/resolve segment runs and relative URLs map to src/cli.ts", () => {
  const t = tree();
  t.set("tests/gate/y/join.test.ts", `const CLI = join(repoRoot(), "src", "cli.ts"); spawnSync(process.execPath, [CLI]);`);
  t.set("tests/gate/y/resolve.test.ts", `const CLI = resolve(here, "..", "..", "..", "src", "cli.ts");`);
  t.set("tests/gate/y/url.test.ts", `const CLI = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));`);
  t.set("tests/gate/y/argv.test.ts", `spawnSync("node", ["--import", "tsx", '../../../src/cli.ts', "deps"]);`);
  t.set("tests/gate/y/dir.test.ts", `const dir = join(root, "src"); // not a file: no edge`);
  const r = mod.computeAffected(["src/a.ts"], t);
  assert.equal(r.full, null);
  assert.deepEqual(r.tests, ["tests/gate/x/b.test.ts", "tests/gate/x/spawn.test.ts", "tests/gate/y/argv.test.ts", "tests/gate/y/join.test.ts", "tests/gate/y/resolve.test.ts", "tests/gate/y/url.test.ts"]);
});

const real = (() => { let c: ReturnType<typeof mod.collect> | null = null; return () => (c ??= mod.collect(repoRoot(), "HEAD")); })();

test("split-cli-device T1: on the real tree, a src/cli.ts edit selects every test that spawns the CLI", () => {
  const { files } = real();
  const known = new Set(files.keys());
  const spawners = ["tests/gate/cli/deps.test.ts", "tests/gate/tooling/actions.test.ts", "tests/gate/tooling/check-bundle.test.ts",
    "tests/gate/tooling/screens.test.ts", "tests/gate/tooling/sizediff.test.ts", "tests/gate/tooling/trace-prop.test.ts"];
  for (const t of spawners) assert.ok(mod.mentionsIn(files.get(t) ?? "", known, t).has("src/cli.ts"), `${t} has a direct src/cli.ts edge`);
  const r = mod.computeAffected(["src/cli.ts"], files);
  assert.equal(r.full, null);
  // the last three were not selected at all before T1 (no accidental chain reached them)
  for (const t of [...spawners, "tests/gate/cli/setup-vm.test.ts", "tests/gate/cli/render-module.test.ts", "tests/artifact/cli-help.test.ts"]) {
    assert.ok(r.tests.includes(t), t);
  }
});

// ---- split-ast-match-lower T1: name-level edges through pure re-export facades ----
const facadeTree = (): Files => new Map<string, string | null>([
  ["src/f/walk.ts", `export function walk() {}\nexport const W = 1;`],
  ["src/f/sites.ts", `export function sites() {}\nexport type Site = number;`],
  ["src/f/uses.ts", `export const uses = 2, more = 3;`],
  // the facade: comments + re-exports only (named, star, nested facade)
  ["src/f/ast.ts", `// facade\nexport { walk, W as WW } from "./walk.ts";\nexport * from "./sites.ts";\nexport * from "./inner.ts";`],
  ["src/f/inner.ts", `export { uses, more } from "./uses.ts";`],
  ["tests/gate/f/walker.test.ts", `import { walk } from "../../../src/f/ast.ts";`],
  ["tests/gate/f/sitey.test.ts", `import { sites, type Site } from "../../../src/f/ast.ts";`],
  ["tests/gate/f/usey.test.ts", `import { more } from "../../../src/f/ast.ts";`],
  ["tests/gate/f/ns.test.ts", `import * as A from "../../../src/f/ast.ts";`],
  ["tests/gate/f/mixed.test.ts", `import { walk } from "../../../src/f/ast.ts"; const m = await import("../../../src/f/ast.ts");`],
  ["tests/gate/f/unknown.test.ts", `import { nope } from "../../../src/f/ast.ts";`],
]);
const sel = (c: string, t: Files = facadeTree()) => mod.computeAffected([c], t).tests;

test("split-ast-match-lower T1: a named import from a pure facade depends only on the defining module", () => {
  const whole = ["tests/gate/f/mixed.test.ts", "tests/gate/f/ns.test.ts", "tests/gate/f/unknown.test.ts"];
  assert.deepEqual(sel("src/f/walk.ts"), [...whole, "tests/gate/f/walker.test.ts"].sort());
  assert.deepEqual(sel("src/f/sites.ts"), [...whole, "tests/gate/f/sitey.test.ts"].sort());
  assert.deepEqual(sel("src/f/uses.ts"), [...whole, "tests/gate/f/usey.test.ts"].sort()); // star -> nested facade -> uses.ts
  // the facade's own export list still selects every importer
  assert.equal(sel("src/f/ast.ts").length, 6);
  // old whole-module behaviour is still available and is a superset
  assert.equal(mod.computeAffected(["src/f/walk.ts"], facadeTree(), { facades: false }).tests.length, 6);
});
test("split-ast-match-lower T1: facades with local code or unresolvable stars keep whole-module edges", () => {
  const local = facadeTree(); local.set("src/f/ast.ts", local.get("src/f/ast.ts") + `\nexport const extra = 1;`);
  assert.equal(sel("src/f/walk.ts", local).length, 6);
  const dyn = facadeTree(); dyn.set("src/f/sites.ts", `export const { sites } = make();`); // star target names unknown
  assert.ok(sel("src/f/sites.ts", dyn).includes("tests/gate/f/sitey.test.ts"));
  assert.ok(sel("src/f/sites.ts", dyn).includes("tests/gate/f/usey.test.ts")); // \`more\` is only reachable through stars
  assert.ok(!sel("src/f/sites.ts", dyn).includes("tests/gate/f/walker.test.ts")); // \`walk\` is an explicit re-export
  const url = facadeTree(); url.set("tests/gate/f/walker.test.ts", `import { walk } from "../../../src/f/ast.ts"; readFileSync(new URL("../../../src/f/ast.ts", import.meta.url));`);
  assert.ok(sel("src/f/sites.ts", url).includes("tests/gate/f/walker.test.ts")); // path also used as a mention
  const def = facadeTree(); def.set("tests/gate/f/walker.test.ts", `import walkDefault, { walk } from "../../../src/f/ast.ts";`);
  assert.ok(sel("src/f/sites.ts", def).includes("tests/gate/f/walker.test.ts"));
});

// Cross-check: facade precision may only drop a test when the changed file sits behind a pure
// facade the test reaches; path-mention changes only add. Everything else must stay selected.
test("split-ast-match-lower T1: no false negatives vs whole-module edges on 25 src files (5 fixed + 20 seeded-random)", () => {
  const { files } = real();
  const srcs = [...files.keys()].filter((f) => /^src\/.*\.(?:ts|mjs)$/.test(f)).sort();
  let seed = 20261214; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  // fixed: the big files, plus modules behind the real pure facade src/name-overlay/index.ts
  const sample = new Set<string>(["src/passes/ast.ts", "src/emit/lower.ts", "src/cli.ts", "src/name-overlay/id.ts", "src/name-overlay/render.ts"]);
  while (sample.size < 25) sample.add(srcs[Math.floor(rnd() * srcs.length)]!);
  // Independent oracle on the old whole-module graph: may test t stop depending on c? Only if every
  // path t -> c passes THROUGH a pure facade (a facade's re-exports are what name-level edges trim);
  // c still reachable with facades as dead ends means t must stay selected.
  const reachableAvoidingFacades = (fast: boolean, t: string, c: string) => {
    const g = mod.graph(files, { facades: false, fast });
    const seen = new Set([t]); const stack = [t];
    while (stack.length) {
      const f = stack.pop()!;
      if (f === c) return true;
      if (f !== t && g.isFacade(f)) continue;
      for (const d of g.deps.get(f) ?? []) if (!seen.has(d)) { seen.add(d); if (!d.endsWith(".test.ts") || d === c) stack.push(d); }
    }
    return false;
  };
  let dropped = 0;
  // default mode saturates on main (prose path mentions chain most of src together), so the
  // --fast (import-only) mode is where facade precision is visible; check both.
  for (const fast of [false, true]) for (const c of sample) {
    const before = mod.computeAffected([c], files, { facades: false, fast });
    const after = mod.computeAffected([c], files, { fast });
    if (before.full !== null) continue;
    assert.equal(after.full, null, c);
    const lost = before.tests.filter((t) => !after.tests.includes(t));
    for (const t of lost) assert.ok(!reachableAvoidingFacades(fast, t, c), `${c} (fast=${fast}): ${t} dropped but reaches it without a facade`);
    dropped += lost.length;
  }
  assert.ok(dropped > 0, "the facade path was exercised (src/name-overlay/id.ts drops tests in --fast mode)");
});

test("path mentions only inside comments of non-test source create no edge; strings and test comments still do", () => {
  const t = () => new Map<string, string | null>([
    ["src/cli.ts", `export const cli = 1;`],
    ["src/svc.ts", `// spawns src/cli.ts\n/* also src/cli.ts */ export const s = /\\/\\/src\\/x/; const u = \`a\${1}\`; // src/cli.ts`],
    ["src/str.ts", `export const p = "src/cli.ts"; // note`],
    ["tests/gate/x/s.test.ts", `import "../../../src/svc.ts";`],
    ["tests/gate/x/t.test.ts", `// runs src/cli.ts\nexport {};`],
    ["tests/gate/x/u.test.ts", `import "../../../src/str.ts";`],
  ]);
  const g = mod.graph(t());
  assert.ok(!g.deps.get("src/svc.ts")!.has("src/cli.ts"), "comment mention must not link");
  assert.ok(g.deps.get("src/str.ts")!.has("src/cli.ts"), "string mention links");
  assert.ok(g.deps.get("tests/gate/x/t.test.ts")!.has("src/cli.ts"), "test comment mention links");
});
