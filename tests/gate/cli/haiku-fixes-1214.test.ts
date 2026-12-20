// haiku-exp round 1 (2026-12-14): new-user friction on a 30 MB real app.
// F1 env re-run line, F2 heap re-exec, F3 positional/--out output, F4 progress,
// F6 heavy-run slots, F7 per-command help + --info flag order, F9 init.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync, closeSync, openSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { repoRoot } from "../../support/paths.ts";
import { envUnresolvedHint, rerunCommand, shellQuote } from "../../../src/util/cli-rerun.ts";
import { acquireHeavySlot, HELD_ENV } from "../../../src/util/heavy-lock.ts";
import { DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, heapLimitFor } from "../../../src/util/heap-reexec.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const FIX = join(repoRoot(), "tests", "fixtures", "constructs", "01-if-else-chain", "v96.hbc");

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete e[HELD_ENV];
  delete e.HBC2JS_HEAP_REEXEC;
  return e;
}
function run(args: readonly string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: env(extra) });
}
function tmp(): string {
  return mkdtempSync(join(tmpdir(), "hbc2js-hf1214-"));
}

test("F1: rerunCommand keeps the real node + script path, appends --lenient-env once, quotes", () => {
  const parts = { execPath: "/usr/bin/node", execArgv: ["--max-old-space-size=100"], script: "/x/dist/cli.js", args: ["decompile", "my app.hbc", "out.js"] };
  assert.equal(rerunCommand(parts, { addArgs: ["--lenient-env"] }), "/usr/bin/node --max-old-space-size=100 /x/dist/cli.js decompile 'my app.hbc' out.js --lenient-env");
  assert.equal(rerunCommand({ ...parts, args: [...parts.args, "--lenient-env"] }, { addArgs: ["--lenient-env"] }).match(/--lenient-env/g)?.length, 1);
  assert.equal(rerunCommand(parts, { nodeFlags: ["--max-old-space-size=9000"] }), "/usr/bin/node --max-old-space-size=9000 /x/dist/cli.js decompile 'my app.hbc' out.js");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  const hint = envUnresolvedHint("8 environment access(es) could not be resolved statically", "node /x/cli.js decompile a.hbc --lenient-env");
  assert.match(hint, /re-run with --lenient-env:\n\s+node \/x\/cli\.js decompile a\.hbc --lenient-env$/);
  assert.doesNotMatch(hint, /command -v/);
});

test("F2: a bundle too big for the default heap re-runs itself with a sized heap and says so", (t) => {
  const size = 20 * 2 ** 20;
  if (heapLimitFor(size, getHeapStatistics().heap_size_limit / 2 ** 20, totalmem(), DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE) === null) {
    t.skip("this machine's default heap already covers a 20 MB bundle");
    return;
  }
  const dir = tmp();
  try {
    const big = join(dir, "big.hbc");
    closeSync(openSync(big, "w"));
    truncateSync(big, size); // sparse: not a real bundle, the child fails fast on the magic
    const r = run(["decompile", big], { HBC2JS_LOCK_DIR: join(dir, "locks") });
    assert.match(r.stderr, /re-running with --max-old-space-size=\d+/);
    assert.match(r.stderr, new RegExp(`Equivalent command: \\S*node\\S* --max-old-space-size=\\d+ \\S*cli\\.ts decompile`));
    assert.doesNotMatch(r.stderr, /command -v/);
    assert.match(r.stderr, /E_BAD_MAGIC/, "the child ran and reported");
    assert.equal(r.status, 3, "the child's exit code comes back");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F3: decompile takes the output as a positional or --out", () => {
  const dir = tmp();
  try {
    for (const args of [["decompile", FIX, join(dir, "a.js")], ["decompile", FIX, "--out", join(dir, "b.js")], ["decompile", FIX, `--out=${join(dir, "c.js")}`]]) {
      const r = run(args);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "", "nothing on stdout when an output file is given");
      assert.ok(readFileSync(args.at(-1)!.replace(/^--out=/, ""), "utf8").length > 100);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F4: --progress prints phase + count lines on stderr; off by default when stderr is not a TTY", () => {
  const on = run(["decompile", FIX, "--progress"], { HBC2JS_PROGRESS_INTERVAL_MS: "0" });
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stderr, /hbc2js decompile: decoding: \d+\/\d+ functions/);
  assert.match(on.stderr, /hbc2js decompile: emitting: \d+\/\d+ functions/);
  const off = run(["decompile", FIX], { HBC2JS_PROGRESS_INTERVAL_MS: "0" });
  assert.doesNotMatch(off.stderr, /functions \[/);
});

test("F7: <cmd> --help prints that command's usage and verbs; help <cmd> is the same text", () => {
  const want: Record<string, RegExp> = {
    init: /hbc2js init <bundle\.hbc> \[--out <dir>\][^]*--lenient-env/,
    secrets: /hosts[^]*paths <host>/,
    query: /who-calls[^]*string-grep/,
    decompile: /\[out\.js\] \| --out <file>[^]*--lenient-env[^]*--progress/,
    equiv: /equiv --boot/,
    info: /hbc2js info <in\.hbc>/,
  };
  for (const [cmd, re] of Object.entries(want)) {
    const r = run([cmd, "--help"]);
    assert.equal(r.status, 0, cmd);
    assert.match(r.stdout, re, cmd);
    assert.doesNotMatch(r.stdout, /^hbc2js \d+\.\d+\.\d+ —/, `${cmd} --help must not be the global usage`);
    assert.equal(run(["help", cmd]).stdout, r.stdout, `help ${cmd}`);
  }
  assert.match(run(["init", FIX, "--help"]).stdout, /^Usage: hbc2js init/);
  assert.match(run(["export", "--help"]).stdout, /hbc2js export <bundle\.hbc> --out <dir>/);
  // Groups whose subcommands print their own help keep it (`hbcproj <sub> --help`, `name llm-fill --help`).
  assert.match(run(["name", "llm-fill", "--help"]).stdout, /^Usage: hbc2js name llm-fill /);
});

test("F7: --info works with flags after the path, and as `info <file>`", () => {
  for (const args of [["--info", FIX, "--json"], [FIX, "--info", "--json"], ["--info", "--json", FIX], ["info", FIX, "--json"]]) {
    const r = run(args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).kind, "info", args.join(" "));
  }
});

test("F9: init accepts --lenient-env and --progress; a bad input fails loudly", () => {
  const dir = tmp();
  try {
    const ok = run(["init", FIX, "--out", join(dir, "p"), "--lenient-env", "--progress"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(existsSync(join(dir, "p", "project.hbcproj")));
    assert.match(ok.stderr, /hbc2js init: split: \d+ modules/);
    const junk = join(dir, "junk.hbc");
    writeFileSync(junk, Buffer.alloc(64));
    const bad = run(["init", junk, "--out", join(dir, "q")]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /hbc2js init: FAILED \(no .*project\.hbcproj written\): E_(BAD_MAGIC|TRUNCATED)/);
    const none = run(["init"]);
    assert.equal(none.status, 2);
    assert.match(none.stderr, /no input bundle given/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F6: heavy slots: N at once, the next waits and says so, stale pids are taken over", () => {
  const dir = tmp();
  const saved = process.env[HELD_ENV];
  try {
    const lines: string[] = [];
    const take = (slots: number) => {
      delete process.env[HELD_ENV];
      return acquireHeavySlot({ dir, slots, pollMs: 10, timeoutMs: 50, label: "test", log: (l) => lines.push(l) });
    };
    const a = take(2);
    const b = take(2);
    assert.ok(a !== null && b !== null && a.path !== b.path, "two slots");
    assert.equal(take(2), null, "the third run waits (and times out here)");
    assert.match(lines.join("\n"), /waiting for heavy slot\.\.\. all 2 held by pid \d+ \(test\)/);
    b!.release();
    const c = take(2);
    assert.ok(c !== null, "a released slot is free again");
    a!.release();
    c!.release();
    writeFileSync(join(dir, "heavy-0.lock"), "999999999\nhbc2js dead run\n");
    const d = take(1);
    assert.ok(d !== null, "a dead holder's slot is taken over");
    d!.release();
    delete process.env[HELD_ENV];
    assert.equal(acquireHeavySlot({ dir, slots: 0 }), null, "HBC2JS_HEAVY_SLOTS=0 turns locking off");
  } finally {
    if (saved === undefined) delete process.env[HELD_ENV];
    else process.env[HELD_ENV] = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F6: a whole-bundle decompile queues behind a held slot, then runs; --no-lock skips the queue", async () => {
  const dir = tmp();
  try {
    const locks = join(dir, "locks");
    const e = env({ HBC2JS_LOCK_DIR: locks, HBC2JS_HEAVY_MIN_BYTES: "0" });
    const free = spawnSync(process.execPath, [CLI, "decompile", FIX, "--no-lock"], { encoding: "utf8", env: e });
    assert.equal(free.status, 0);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(locks, { recursive: true });
    writeFileSync(join(locks, "heavy-0.lock"), `${process.pid}\ntest holder\n`);
    const child = spawn(process.execPath, [CLI, "decompile", FIX, join(dir, "o.js")], { env: e });
    let err = "";
    const code = await new Promise<number>((resolve) => {
      child.stderr.on("data", (d: Buffer) => {
        err += d.toString();
        if (/waiting for heavy slot/.test(err)) rmSync(join(locks, "heavy-0.lock"), { force: true });
      });
      child.on("exit", (c) => resolve(c ?? 1));
    });
    assert.match(err, /waiting for heavy slot\.\.\. all 1 held by pid \d+ \(test holder\)/);
    assert.match(err, /got heavy slot 0/);
    assert.equal(code, 0);
    assert.ok(existsSync(join(dir, "o.js")));
    assert.ok(!existsSync(join(locks, "heavy-0.lock")), "released at exit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F10: find-string maps matching strings to the functions that load them and their Metro modules, no decompile", () => {
  const RN = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");
  const r = run(["find-string", RN, "^https?://", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout) as { kind: string; total: number; rows: { sid: number; string: string; fns: number[]; modules: number[] }[] };
  assert.equal(j.kind, "strings");
  assert.ok(j.total > 0, "the RN template has URL strings");
  for (const row of j.rows) assert.match(row.string, /^https?:\/\//);
  const used = j.rows.find((row) => row.fns.length > 0 && row.modules.length > 0);
  assert.ok(used !== undefined, "at least one URL is loaded by a function inside a Metro module");
  const src = run(["decompile", RN, "--fn", String(used.fns[0])]);
  assert.equal(src.status, 0, src.stderr);
  assert.ok(src.stdout.includes(used.string.slice(0, 20)), "the scoped decompile of that function shows the string");
  const text = run(["find-string", FIX, "side EFFECTS", "-i"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^s\d+\t"side effects:"\tfns=0\tmodules=-\tuse=code\tcode-used$/m);
  assert.equal(run(["find-string", FIX]).status, 2, "missing regex is a usage error");
});

test("F11/F12/F13: secrets hosts/paths list the URL literals (was stubbed empty); string-grep shows fns/modules; empty queries say no rows", () => {
  const RN = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");
  const dir = tmp();
  try {
    const art = join(dir, "art");
    const split = run(["decompile", RN, "--split", art]);
    assert.equal(split.status, 0, split.stderr);
    const urls = (JSON.parse(run(["find-string", RN, "^https?://[a-z]", "--json"]).stdout) as { rows: { string: string }[] }).rows;
    assert.ok(urls.length > 0);
    const host = /^https?:\/\/([^/?#:]+)/.exec(urls[0]!.string)![1]!.toLowerCase();
    const hosts = run(["secrets", "hosts", "--artifact", art]);
    assert.equal(hosts.status, 0, hosts.stderr);
    assert.doesNotMatch(hosts.stdout, /^total:0$/m, "secrets hosts must not be empty when the string table has URLs");
    assert.match(hosts.stdout, new RegExp(`^${host.replace(/\./g, "\\.")}  paths:\\d+  fns:\\d+$`, "m"));
    const paths = run(["secrets", "paths", host, "--artifact", art]);
    assert.doesNotMatch(paths.stdout, /^total:0$/m);
    const grep = run(["query", "string-grep", "https://", "--artifact", art]);
    assert.equal(grep.status, 0, grep.stderr);
    assert.match(grep.stdout, /  fns:[\d,]+  modules:[\d,-]+$/m);
    const none = run(["query", "global-uses", "noSuchGlobalAnywhere_hf1214", "--artifact", art]);
    assert.match(none.stdout, /^no rows: /m);
    const noHost = run(["secrets", "paths", "no-such-host.invalid", "--artifact", art]);
    assert.match(noHost.stdout, /^no rows: /m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
