// docs/specs/34-rea-provider.md — the `hbc2js-machine/1` JSON contract, exercised
// through the real CLI in a child process (argv arrays, never a shell string).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../support/paths.ts";
import { VERSION } from "../../src/version.ts";
import { oldSpaceLimitBytes } from "../../src/util/heap-reexec.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const FIX = join(repoRoot(), "tests", "fixtures");
const construct = (name: string, v: string): string => join(FIX, "constructs", name, `${v}.hbc`);
const RN = join(FIX, "bundles", "rn-template-0.72", "index.android.hbc");

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}
function cli(args: readonly string[], opts: { env?: Record<string, string>; execArgv?: string[] } = {}): Run {
  const r = spawnSync(process.execPath, [...(opts.execArgv ?? []), CLI, ...args], { encoding: "utf8", shell: false, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...opts.env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function json(args: readonly string[], opts: Parameters<typeof cli>[1] = {}): { status: number | null; j: any } {
  const r = cli(args, opts);
  return { status: r.status, j: JSON.parse(r.stdout) };
}

test("machine 1: --version --json reports contract 1, VERSION and registry-derived hbcVersions", () => {
  const { status, j } = json(["--version", "--json"]);
  assert.equal(status, 0);
  assert.equal(j.schema, "hbc2js-machine/1");
  assert.equal(j.kind, "version");
  assert.equal(j.contract, 1);
  assert.equal(j.hbc2js, VERSION);
  assert.deepEqual(j.hbcVersions, [84, 90, 94, 96, 98, 99]);
  assert.equal(typeof j.node, "string");
  assert.deepEqual(j.calls, ["info", "modules", "function", "strings"]);
  // Text mode is unchanged.
  assert.equal(cli(["--version"]).stdout.trim(), VERSION);
});

test("machine 2: --info --json carries schema, input digest and warnings (W_LAYOUT_ASSUMED on ambiguous v98)", () => {
  const f = construct("01-if-else-chain", "v94");
  const { status, j } = json(["--info", f, "--json"]);
  assert.equal(status, 0);
  assert.equal(j.schema, "hbc2js-machine/1");
  assert.equal(j.kind, "info");
  assert.equal(j.input.sha256, createHash("sha256").update(readFileSync(f)).digest("hex"));
  assert.equal(j.input.bytes, readFileSync(f).length);
  assert.deepEqual(j.warnings, []);
  assert.equal(j.version, 94); // pre-contract fields still present
  const amb = json(["--info", construct("20-let-const-tdz", "v98"), "--json"]).j;
  assert.equal(amb.warnings.length, 1);
  assert.equal(amb.warnings[0].code, "W_LAYOUT_ASSUMED");
  assert.match(amb.warnings[0].message, /--opcode-table/);
});

test("machine 3: modules --json matches --split modules, pages exactly once; non-Metro is metro:false", () => {
  const out = mkdtempSync(join(tmpdir(), "hbc2js-mc-split-"));
  try {
    assert.equal(cli([RN, "--split", out]).status, 0);
    const split = JSON.parse(readFileSync(join(out, "MODULES.json"), "utf8")) as { modules: { id: number; factoryFunctionIndex: number; deps: number[] }[] };
    const full = json(["modules", RN, "--json", "--limit", "100000"]).j;
    assert.equal(full.kind, "modules");
    assert.equal(full.metro, true);
    assert.equal(full.total, split.modules.length);
    assert.equal(full.next, null);
    const want = [...split.modules].sort((a, b) => a.id - b.id).map((m) => ({ id: m.id, factoryFn: m.factoryFunctionIndex, deps: m.deps }));
    assert.deepEqual(full.rows.map((r: any) => ({ id: r.id, factoryFn: r.factoryFn, deps: r.deps })), want);
    for (const r of full.rows) assert.ok(Number.isInteger(r.fnCount) && r.fnCount >= 1);
    // Paging: offset+limit walks the list exactly once.
    const seen: number[] = [];
    let offset = 0;
    for (;;) {
      const p = json(["modules", RN, "--json", "--offset", String(offset), "--limit", "150"]).j;
      assert.equal(p.offset, offset);
      seen.push(...p.rows.map((r: any) => r.id));
      if (p.next === null) break;
      offset = p.next;
    }
    assert.deepEqual(seen, full.rows.map((r: any) => r.id));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  const non = json(["modules", construct("01-if-else-chain", "v94"), "--json"]);
  assert.equal(non.status, 0);
  assert.equal(non.j.metro, false);
  assert.deepEqual(non.j.rows, []);
  assert.equal(non.j.total, 0);
});

test("machine 4: decompile --fn N --json source is byte-equal to text mode; --module M equals its factory --fn", () => {
  const f = construct("22-nested-closures-counters", "v94");
  const text = cli(["decompile", f, "--fn", "2"]);
  const { status, j } = json(["decompile", f, "--fn", "2", "--json"]);
  assert.equal(status, 0);
  assert.equal(j.kind, "function");
  assert.equal(j.fn, 2);
  assert.equal(j.source, text.stdout);
  assert.equal(j.verified.syntax, true);
  assert.equal(j.verified.structurer, true);
  assert.equal(j.input.sha256, createHash("sha256").update(readFileSync(f)).digest("hex"));
  const row = json(["modules", RN, "--json", "--limit", "1"]).j.rows[0];
  const byModule = json(["decompile", RN, "--module", String(row.id), "--json"]).j;
  const byFn = json(["decompile", RN, "--fn", String(row.factoryFn), "--json"]).j;
  assert.equal(byModule.factoryOf, row.id);
  assert.equal(byModule.fn, row.factoryFn);
  assert.equal(byModule.source, byFn.source);
  assert.equal(byFn.moduleId, row.id);
});

test("machine 5: errors are a JSON envelope with spec 00 section 6.3 exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-mc-err-"));
  try {
    const good = construct("22-nested-closures-counters", "v94");
    const bytes = readFileSync(good);
    const truncated = join(dir, "trunc.hbc");
    writeFileSync(truncated, bytes.subarray(0, 100));
    const future = join(dir, "future.hbc");
    const b = Buffer.from(bytes);
    b.writeUInt32LE(200, 8);
    writeFileSync(future, b);
    const cases: { args: string[]; status: number; code: string }[] = [
      { args: ["--info", join(dir, "missing.hbc"), "--json"], status: 2, code: "E_IO" },
      { args: ["modules", join(dir, "missing.hbc"), "--json"], status: 2, code: "E_IO" },
      { args: ["--info", truncated, "--json"], status: 3, code: "E_TRUNCATED" },
      { args: ["decompile", truncated, "--fn", "0", "--json"], status: 3, code: "E_TRUNCATED" },
      { args: ["decompile", good, "--fn", "99999", "--json"], status: 2, code: "E_BAD_FUNCTION_ID" },
      { args: ["decompile", good, "--fn", "abc", "--json"], status: 2, code: "E_BAD_FUNCTION_ID" },
      { args: ["--info", future, "--json"], status: 4, code: "E_UNSUPPORTED_VERSION" },
      { args: ["modules", future, "--json"], status: 4, code: "E_UNSUPPORTED_VERSION" },
    ];
    for (const c of cases) {
      const { status, j } = json(c.args);
      assert.equal(status, c.status, c.args.join(" "));
      assert.equal(j.schema, "hbc2js-machine/1");
      assert.equal(j.kind, "error");
      assert.equal(j.ok, false);
      assert.equal(j.error.code, c.code, c.args.join(" "));
      assert.equal(typeof j.error.message, "string");
      assert.equal(typeof j.error.context, "object");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("machine 6: the machine calls create no files and spawn no children", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "hbc2js-mc-home-"));
  const logDir = mkdtempSync(join(tmpdir(), "hbc2js-mc-spy-"));
  const log = join(logDir, "spy.log");
  try {
    const env = { HOME: sandbox, TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox, HBC2JS_SPY_LOG: log };
    const execArgv = ["--import", join(repoRoot(), "tests", "cli", "spy-child-process.mjs")];
    const f = construct("22-nested-closures-counters", "v94");
    const calls: string[][] = [
      ["--version", "--json"],
      ["--info", f, "--json"],
      ["modules", f, "--json"],
      ["decompile", f, "--fn", "2", "--json"],
      ["find-string", f, ".", "--json", "--no-cache"],
    ];
    for (const c of calls) {
      const r = cli(c, { env, execArgv });
      assert.equal(r.status, 0, `${c.join(" ")}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).ok, true);
    }
    assert.deepEqual(readdirSync(sandbox), [], "no file created under HOME/TMPDIR");
    assert.equal(existsSync(log), false, "child_process was called");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("machine 6b (rea#7038): no machine call attempts a network connection, even with network and AI settings in the environment", () => {
  const logDir = mkdtempSync(join(tmpdir(), "hbc2js-mc-net-"));
  const log = join(logDir, "net.log");
  const spy = join(repoRoot(), "tests", "cli", "spy-network.mjs");
  try {
    const env = { HBC2JS_NET_LOG: log, HBC2JS_LLM_BACKEND: "haiku", ANTHROPIC_API_KEY: "unused" };
    const execArgv = ["--import", spy];
    const f = construct("22-nested-closures-counters", "v94");
    const calls: string[][] = [
      ["--version", "--json"],
      ["--info", f, "--json"],
      ["modules", f, "--json"],
      ["decompile", f, "--fn", "2", "--json"],
      ["find-string", f, ".", "--json", "--no-cache"],
    ];
    for (const c of calls) {
      const r = cli(c, { env, execArgv });
      assert.equal(r.status, 0, `${c.join(" ")}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).ok, true);
    }
    assert.equal(existsSync(log), false, "a machine call attempted network access");

    const probe = 'for (const f of [() => fetch("http://127.0.0.1:9"), () => require("node:net").connect(9, "127.0.0.1"), () => require("node:https").get("https://127.0.0.1:9")]) { try { f(); } catch {} }';
    const control = spawnSync(process.execPath, ["--import", spy, "-e", probe], { encoding: "utf8", env: { ...process.env, HBC2JS_NET_LOG: log } });
    assert.equal(control.status, 0, control.stderr);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["fetch", "net.connect", "node:https.get"], "the spy must see real attempts");
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("machine 7: a heap limit too small for the input is E_RESOURCE (exit 3) with requiredMb, never an OOM", () => {
  // fn-fast-1214: a scoped --fn run needs far less than the whole-bundle
  // estimate, so the limit is near the smallest the CLI itself loads in (heap_size_limit ~128 MB).
  const r = cli(["decompile", RN, "--fn", "1", "--json"], { env: { NODE_OPTIONS: "--max-old-space-size=32" } });
  assert.equal(r.status, 3);
  const j = JSON.parse(r.stdout);
  assert.equal(j.error.code, "E_RESOURCE");
  assert.ok(j.error.context.requiredMb > 64);
});

test("machine 7b (linux-fix-1221): the heap preflight runs before the parse, so a too-small heap is E_RESOURCE even for an input the parse would choke on", () => {
  // A refused run does no work: an undecodable input of the right size is
  // E_RESOURCE (the preflight), not a decode error from the parse.
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-m7b-"));
  try {
    const junk = join(dir, "junk.hbc");
    writeFileSync(junk, Buffer.alloc(1_300_000, 0x5a));
    const r = cli(["decompile", junk, "--fn", "1", "--json"], { env: { NODE_OPTIONS: "--max-old-space-size=32" } });
    assert.equal(r.status, 3, r.stderr.slice(-400));
    const j = JSON.parse(r.stdout);
    assert.equal(j.error.code, "E_RESOURCE");
    assert.ok(j.error.context.requiredMb > 64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("machine 7c (linux-fix-1221): the preflight compares against the old-space limit, not heap_size_limit (which adds a platform-sized young generation)", () => {
  // Node 24 on Linux reports heap_size_limit 224 MB under --max-old-space-size=32
  // (Node 26 on macOS: 128 MB), so machine 7 OOM-aborted there.
  const big = 4096 * 2 ** 20;
  assert.equal(oldSpaceLimitBytes([], "--max-old-space-size=32", big), 32 * 2 ** 20);
  assert.equal(oldSpaceLimitBytes(["--max-old-space-size=48"], "--max-old-space-size=32", big), 48 * 2 ** 20, "node flags apply after NODE_OPTIONS");
  assert.equal(oldSpaceLimitBytes([], "--foo --max_old_space_size=64 --max-old-space-size 80", big), 80 * 2 ** 20, "last one wins, either spelling");
  assert.equal(oldSpaceLimitBytes([], "", big), big);
  assert.equal(oldSpaceLimitBytes([], "--max-old-space-size=99999", big), big, "never above V8's own limit");
});

test("machine 7d (linux-fix-1221): oldSpaceLimitBytes edge cases (underscore spelling, zero, default env and execArgv)", () => {
  const big = 4096 * 2 ** 20;
  assert.equal(oldSpaceLimitBytes([], "--max_old_space_size=64", big), 64 * 2 ** 20);
  assert.equal(oldSpaceLimitBytes([], "--max-old_space-size=64", big), 64 * 2 ** 20);
  assert.equal(oldSpaceLimitBytes([], "--max-old-space-size=0", big), big, "0 means unset");
  const here = join(repoRoot(), "src/util/heap-reexec.ts");
  const probe = ["--input-type=module", "-e", `import { oldSpaceLimitBytes as f } from ${JSON.stringify(here)}; console.log(f())`];
  const viaEnv = spawnSync(process.execPath, probe, { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=40" } });
  assert.equal(viaEnv.stdout.trim(), String(40 * 2 ** 20), viaEnv.stderr);
  const viaArgv = spawnSync(process.execPath, ["--max-old-space-size=44", ...probe], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(viaArgv.stdout.trim(), String(44 * 2 ** 20), viaArgv.stderr);
});

test("machine 7e (linux-fix-1221): the preflight boundary is exact: need == limit runs, one MB less is E_RESOURCE with that limit", () => {
  // 1 MiB input: need = 96 MiB + 30 MiB = 126 MiB.
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-m7e-"));
  try {
    const junk = join(dir, "junk.hbc");
    writeFileSync(junk, Buffer.alloc(2 ** 20, 0x5a));
    const at = cli(["decompile", junk, "--fn", "1", "--json"], { env: { NODE_OPTIONS: "--max-old-space-size=126" } });
    assert.notEqual(JSON.parse(at.stdout).error?.code, "E_RESOURCE", at.stderr.slice(-300));
    const below = cli(["decompile", junk, "--fn", "1", "--json"], { env: { NODE_OPTIONS: "--max-old-space-size=125" } });
    assert.equal(below.status, 3);
    const j = JSON.parse(below.stdout);
    assert.equal(j.error.code, "E_RESOURCE");
    assert.equal(j.error.context.limitMb, 125);
    assert.equal(j.error.context.requiredMb, 126);
    assert.match(j.error.message, /needs roughly 126 MB .*the limit is 125 MB/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("machine 8 (orchestrator review of L1): --module without --json is a usage error, never a silent whole-bundle decompile", () => {
  const good = construct(readdirSync(join(FIX, "constructs")).find((d) => existsSync(construct(d, "v96")))!, "v96");
  const r = cli(["decompile", good, "--module", "0"]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /E_USAGE/);
  assert.match(r.stderr, /--module.*--json/);
});

test("machine 9: find-string --json names the functions and modules that use a string, honours --limit, and envelopes errors", () => {
  const { status, j } = json(["find-string", RN, "AppRegistry", "--json", "--no-cache"]);
  assert.equal(status, 0);
  assert.equal(j.schema, "hbc2js-machine/1");
  assert.equal(j.kind, "strings");
  assert.equal(j.cache, "off");
  assert.equal(j.input.sha256, createHash("sha256").update(readFileSync(RN)).digest("hex"));
  const row = j.rows.find((r: any) => r.string === "AppRegistry");
  assert.ok(row !== undefined && row.fns.length > 0 && row.modules.length > 0);
  const user = json(["decompile", RN, "--fn", String(row.fns[0]), "--json"]).j;
  assert.match(user.source, /AppRegistry/);
  const one = json(["find-string", RN, ".", "--json", "--no-cache", "--limit", "1"]).j;
  assert.equal(one.rows.length, 1);
  assert.ok(one.total > 1);
  const bad = json(["find-string", RN, "(", "--json", "--no-cache"]);
  assert.equal(bad.status, 2);
  assert.equal(bad.j.error.code, "E_USAGE");
});
