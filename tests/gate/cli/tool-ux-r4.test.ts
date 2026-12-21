// tool-ux-r4-1215: agent-usability findings F1-F13 from haiku round 3
// (cheap agents auditing real apps). One test per finding, named F<n>.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const ITER = join(repoRoot(), "tests", "fixtures", "constructs", "07-for-of-iterable", "v96.hbc");
const RN = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");

function cli(args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", shell: false, maxBuffer: 1 << 28 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

test("F1: --help is short; --help-all has the full command list", () => {
  const short = cli(["--help"]);
  assert.equal(short.status, 0);
  assert.match(short.stdout, /Usage:/);
  assert.match(short.stdout, /--help-all/);
  assert.match(short.stdout, /help skill/);
  assert.ok(short.stdout.length < 6000, `short help is ${short.stdout.length} bytes`);
  const all = cli(["--help-all"]);
  assert.equal(all.status, 0);
  assert.ok(all.stdout.length > short.stdout.length * 2);
  assert.match(all.stdout, /hbc2js sizediff/);
});

test("F3: decompile --fn omits the runtime prelude by default; --with-prelude restores it", (t) => {
  if (!existsSync(ITER)) return t.skip("fixture not built");
  const body = cli(["decompile", ITER, "--fn", "0"]);
  assert.equal(body.status, 0, body.stderr);
  assert.doesNotMatch(body.stdout, /^(function|var) __hbc_/m, "no helper definitions on stdout");
  assert.match(body.stdout, /runtime helpers used .*__hbc_iterBegin/);
  assert.match(body.stdout, /function _fn0\s*\(|__hbc_iterBegin\(/);
  const full = cli(["decompile", ITER, "--fn", "0", "--with-prelude"]);
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /^var __hbc_iterBegin/m);
  assert.ok(full.stdout.length > body.stdout.length);
});

test("F12: decompile --fn --grep prints only matching lines tagged with their fn id", (t) => {
  if (!existsSync(ITER)) return t.skip("fixture not built");
  const r = cli(["decompile", ITER, "--fn", "0", "--grep", "iterNext"]);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.ok(lines.length >= 1);
  for (const l of lines) assert.match(l, /^fn#\d+:\d+: .*iterNext/);
  const none = cli(["decompile", ITER, "--fn", "0", "--grep", "zzzNoSuchThing"]);
  assert.equal(none.status, 1);
  assert.equal(none.stdout, "");
});

test("F2: decompile --module M works in text mode (the module factory, scoped)", (t) => {
  if (!existsSync(RN)) return t.skip("bundle not present");
  const r = cli(["decompile", RN, "--module", "0"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /scoped render — function \d+/);
  assert.match(r.stderr, /module 0 = factory fn#\d+/);
});
