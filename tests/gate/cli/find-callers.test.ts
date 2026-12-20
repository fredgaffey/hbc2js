// tool-ux-r4 F6: `hbc2js find-callers <in.hbc> N` — who creates / binds /
// calls fn N, from a bytecode scan (no init, no decompile). Synthetic source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { repoRoot } from "../../support/paths.ts";
import { requireHermesc, runHermesc } from "../../support/hermesc.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { decodeFunction } from "../../../src/disasm/decode.ts";
import { findCallers } from "../../../src/find-callers.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const SRC = `
function outer(seed) {
  function target(x) { return x * seed + 1; }
  function viaEnv(y) { return target(y) + 2; }
  function notCaller(z) { return z - 3; }
  function byProp(o) { return o.run(5); }
  function passes(cb) { return cb(7); }
  var obj = { k: 1 };
  obj.run = target;
  globalThis.keep = [viaEnv, notCaller, byProp, obj, passes];
  passes(target);
  return target(1);
}
function stranger(o) { return o.run(9); }
globalThis.out = outer(2);
globalThis.st = stranger;
`;

function build(t: TestContext): { path: string; byName: Map<string, number> } | null {
  const h = requireHermesc(t, 96);
  if (h === null) return null;
  const dir = mkdtempSync(join(tmpdir(), "find-callers-"));
  writeFileSync(join(dir, "a.js"), SRC);
  const r = runHermesc(h, ["-O", "-emit-binary", "-out=a.hbc", "a.js"], dir);
  assert.equal(r.status, 0, r.stderr);
  const path = join(dir, "a.hbc");
  const mod = parseHbc(readFileSync(path));
  const byName = new Map<string, number>();
  for (let i = 0; i < mod.functions.length; i++) byName.set(decodeFunction(mod, i).name, i);
  return { path, byName };
}

test("F6: findCallers reports creator, bindings, direct/env callers, callback passes; not unrelated fns", (t) => {
  const b = build(t);
  if (b === null) return;
  const mod = parseHbc(readFileSync(b.path));
  const target = b.byName.get("target")!;
  const r = findCallers(mod, decodeFunction, target);
  assert.deepEqual(r.creators.map((c) => c.fn), [b.byName.get("outer")]);
  assert.ok(r.bindings.some((x) => x.kind === "property" && x.name === "run"), JSON.stringify(r.bindings));
  const callers = new Set(r.refs.filter((x) => x.kind === "call").map((x) => x.fn));
  assert.ok(callers.has(b.byName.get("viaEnv")!), JSON.stringify(r.refs));
  assert.ok(callers.has(b.byName.get("outer")!), JSON.stringify(r.refs));
  assert.ok(!r.refs.some((x) => x.fn === b.byName.get("notCaller")), "notCaller never touches target");
  assert.ok(r.refs.some((x) => x.kind === "passed" && x.fn === b.byName.get("outer")), "passed as a callback");
  // byProp reads .run inside the family: a by-name reference; stranger is outside the family.
  assert.ok(r.refs.some((x) => x.kind === "by-name" && x.fn === b.byName.get("byProp")), JSON.stringify(r.refs));
  assert.ok(!r.refs.some((x) => x.fn === b.byName.get("stranger")));
  assert.ok(r.elsewhere.some((x) => x.fn === b.byName.get("stranger") && x.name === "run"));
  for (const x of r.refs) assert.ok(x.offset >= 0 && typeof x.via === "string");
});

test("F6: find-callers CLI prints text and --json; bad id is a usage error", (t) => {
  const b = build(t);
  if (b === null) return;
  const target = b.byName.get("target")!;
  const run = (args: readonly string[]) => spawnSync(process.execPath, [CLI, "find-callers", ...args], { encoding: "utf8" });
  const txt = run([b.path, String(target)]);
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, new RegExp(`^fn#${target} "target"`, "m"));
  assert.match(txt.stdout, /created by: fn#\d+ "outer"/);
  assert.match(txt.stdout, new RegExp(`call +fn#${b.byName.get("viaEnv")} "viaEnv"`));
  const js = run([b.path, String(target), "--json"]);
  assert.equal(js.status, 0, js.stderr);
  const o = JSON.parse(js.stdout) as { target: number; refs: unknown[] };
  assert.equal(o.target, target);
  assert.ok(o.refs.length >= 2);
  const bad = run([b.path, "999999"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /no function 999999/);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /find-callers <in.hbc> N/);
});
