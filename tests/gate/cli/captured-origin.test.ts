// tool-ux-r4 F7: a scoped `decompile --fn` names what each captured `_eN_M`
// holds when its single store says so: a Metro import (module id + the
// property read off it) or a closure (fn id + name). Synthetic Metro source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { requireHermesc, runHermesc } from "../../support/hermesc.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { decodeFunction } from "../../../src/disasm/decode.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const SRC = `
var __mods = {};
function __d(factory, id, deps) { __mods[id] = factory; }
__d(function (g, r, i, a, m, e, d) {
  var helper = r(d[0]);
  var dflt = r(d[1]).default;
  var label = "tag-value";
  var other = Math.random();
  var def = i(d[2]);
  var ns = a(d[1]);
  var mode = "first-mode";
  function setMode() { mode = "second-mode"; }
  function local(x) { return x + 1; }
  function inner(y) { return helper.go(y) + dflt(y) + local(y) + label + other + def + ns.k + mode; }
  e.inner = inner;
  e.setMode = setMode;
}, 7, [3, 4, 5]);
`;

test("F7: decompile --fn names captured imports and closures (module + export name, fn id)", (t) => {
  const h = requireHermesc(t, 96);
  if (h === null) return;
  const dir = mkdtempSync(join(tmpdir(), "captured-origin-"));
  writeFileSync(join(dir, "a.js"), SRC);
  const c = runHermesc(h, ["-O", "-emit-binary", "-out=a.hbc", "a.js"], dir);
  assert.equal(c.status, 0, c.stderr);
  const path = join(dir, "a.hbc");
  const mod = parseHbc(readFileSync(path));
  const byName = new Map<string, number>();
  for (let i = 0; i < mod.functions.length; i++) byName.set(decodeFunction(mod, i).name, i);
  const inner = byName.get("inner")!;
  const r = spawnSync(process.execPath, [CLI, "decompile", path, "--fn", String(inner)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split("\n").find((l) => l.includes("captured values")) ?? "";
  assert.match(line, /_e\d+_\d+ = module 3\b/, r.stdout);
  assert.match(line, /_e\d+_\d+ = module 4 \.default/);
  assert.match(line, new RegExp(`_e\\d+_\\d+ = fn#${byName.get("local")} "local"`));
  assert.match(line, /_e\d+_\d+ = "tag-value"/);
  assert.match(line, /_e\d+_\d+ = module 5 \(default import\)/);
  assert.match(line, /_e\d+_\d+ = module 4 \(namespace import\)/);
  assert.doesNotMatch(line, /random/, "an unresolvable value is left out, not guessed");
  assert.doesNotMatch(line, /-mode/, "a slot stored twice is left out");
  // The library/export render keeps the old text (option off by default).
  const plain = spawnSync(process.execPath, [CLI, "decompile", path, "--fn", String(inner), "--json"], { encoding: "utf8" });
  assert.doesNotMatch(plain.stdout, /captured values/);
});
