// Network policy: `hbc2js download` is the only command that fetches files,
// `deps` reads local files only, and AI backends run only behind `--ai`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseDepsArgs } from "../../../src/deps/cli-args.ts";
import { AI_OFF_MESSAGE, backendForId, selectBackendId } from "../../../src/readability/backends.ts";
import { repoRoot } from "../../support/paths.ts";

const ROOT = repoRoot();
const CLI = join(ROOT, "src", "cli.ts");
const HBC = join(ROOT, "tests", "fixtures", "constructs", "04-for-loop-basic", "v96.hbc");

function run(argv: readonly string[], env: Readonly<Record<string, string>> = {}): { status: number | null; out: string; attempts: string } {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-net-policy-"));
  const log = join(dir, "net.log");
  const { HBC2JS_LLM_BACKEND: _drop, ...base } = process.env;
  try {
    const r = spawnSync(process.execPath, ["--import", join(ROOT, "tests", "cli", "spy-network.mjs"), CLI, ...argv], {
      encoding: "utf8",
      input: "",
      cwd: dir,
      timeout: 60_000,
      env: { ...base, HBC2JS_NET_LOG: log, XDG_CACHE_HOME: join(dir, "cache"), HBC2JS_CLAUDE_BIN: join(dir, "no-claude"), ...env },
    });
    return { status: r.status, out: r.stdout + r.stderr, attempts: existsSync(log) ? readFileSync(log, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("network policy: the former deps network flags point at the download command", () => {
  for (const flag of ["--online", "--confirm", "--confirm-cache", "--confirm-jobs"]) {
    assert.equal(parseDepsArgs(["app.hbc", flag]).movedFlag, flag);
  }
  assert.equal(parseDepsArgs(["app.hbc", "--offline"]).movedFlag, undefined);
  assert.equal(parseDepsArgs(["app.hbc", "--offline"]).input, "app.hbc");
  const r = run(["deps", HBC, "--confirm"]);
  assert.equal(r.status, 2);
  assert.match(r.out, /hbc2js download packages/);
  assert.equal(r.attempts, "");
});

test("network policy: deps runs without a network attempt", () => {
  const r = run(["deps", HBC, "--json"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.attempts, "");
});

test("network policy: AI commands refuse without --ai, also when the environment names an AI backend", () => {
  const cases: readonly (readonly [readonly string[], Readonly<Record<string, string>>])[] = [
    [["name", "llm-fill", HBC], {}],
    [["name", "llm-fill", HBC, "--backend", "haiku"], { ANTHROPIC_API_KEY: "unused" }],
    [["readability", "agent", "project", "--fn", "0", "--hbc", HBC], {}],
    [["mcp-server", "project", "--llm-backend", "claude-cli"], {}],
    [["mcp-server", "project"], { HBC2JS_LLM_BACKEND: "haiku", ANTHROPIC_API_KEY: "unused" }],
    [["ui-server", "project", "--llm-backend", "haiku"], { ANTHROPIC_API_KEY: "unused" }],
  ];
  for (const [argv, env] of cases) {
    const r = run(argv, env);
    assert.notEqual(r.status, 0, argv.join(" "));
    assert.ok(r.out.includes(AI_OFF_MESSAGE), `${argv.join(" ")}: ${r.out}`);
    assert.equal(r.attempts, "");
  }
});

test("network policy: backend selection is local without --ai and claude-cli with it", () => {
  assert.equal(selectBackendId(undefined, {}, false), "heuristic");
  assert.equal(selectBackendId(undefined, {}, true), "claude-cli");
  assert.equal(selectBackendId("fake", {}, false), "fake");
  assert.throws(() => selectBackendId(undefined, { HBC2JS_LLM_BACKEND: "haiku" }, false), /--ai/);
  assert.throws(() => backendForId("claude-cli", { env: {} }), /--ai/);
  assert.equal(backendForId("claude-cli", { env: {}, ai: true }).id, "claude-cli");
});

test("network policy: only the known files contain outbound calls", () => {
  const OUTBOUND = /\bfetch\(|["']node:(?:https|net|tls|dgram|http2|dns)["']|(?:Sync|Async|spawn|execFile)\(\s*["'](?:npm|npx|curl|wget)["']|spawn\((?:config\.)?claudeBin/;
  const found = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(ROOT, "src", f))
    .filter((f) => OUTBOUND.test(readFileSync(f, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "")))
    .map((f) => relative(ROOT, f))
    .sort();
  assert.deepEqual(found, [
    "src/deps/confirm.ts",
    "src/deps/guess.ts",
    "src/readability/agent-driver.ts",
    "src/workers/backends/claude-cli.ts",
    "src/workers/backends/haiku.ts",
  ]);
});
