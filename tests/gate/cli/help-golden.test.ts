// Refactor step CL0 (docs: design landing-plan-cli.md): a golden of {argv, status, stdout, stderr}
// for every CLI help/usage path, recorded on unchanged main. The command-table refactor (CL1+) must
// keep it byte-equal. Regenerate only deliberately: `UPDATE_GOLDEN=1 npm test -- tests/gate/cli/help-golden.test.ts`.
//
// Normalised (and only this): the repo root -> <ROOT>, the per-run scratch dir -> <TMP>, the
// `userVmDir()` cache path -> <VMDIR> (differs mac vs linux), the package VERSION -> <VERSION>.
//
// Excluded cases (never start real work):
//  - `gate`/`sweep`: only --help/-h/help <cmd>; bare, unknown flag and `--oracles|--only|--versions` at the end
//    would run a whole tier of fixtures.
//  - `setup-vm`, `download`: only --help/-h/help <cmd>; bare / any other argv downloads a VM over the network.
//  - `readability rewrite|review|agent`, `name llm-fill`: only --help; other argv may call a model.
//  - `equiv --boot` with real inputs (VM boot) is not exercised; the one boot case uses missing paths and fails at read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { checkGolden } from "../../support/golden.ts";
import { VERSION } from "../../../src/version.ts";
import { userVmDir } from "../../../src/harness/hermes-vm.ts";

const ROOT = repoRoot();
const CLI = join(ROOT, "src", "cli.ts");
const GOLDEN = join(ROOT, "tests", "golden", "cli", "help-usage.json");
const CONCURRENCY = 6;
const TIMEOUT_MS = 30_000;

/** Every dispatchable head in main() (group verbs listed separately) and its value flags (`argv[++i]` / flagValue). */
const VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  "setup-vm": [],
  download: [],
  modules: ["--offset", "--limit"],
  decompile: ["-o", "--out", "--module", "--no-pass", "--fn", "--split", "--store"],
  render: ["--hbc", "--fn", "--store", "--out"],
  "render-module": ["--hbc", "--module", "--store", "--out"],
  "render-modules": ["--hbc", "--store", "--out"],
  query: ["--artifact", "--hbc"],
  project: ["--artifact"],
  secrets: ["--artifact"],
  segregate: ["--deps-report"],
  export: ["--out", "--tier", "--app-name", "--rn-version", "--deps-report", "--substitute"],
  "check-bundle": ["--root"],
  sizediff: ["--by"],
  seams: ["--rn", "--platform"],
  "trace-prop": ["--artifact", "--module"],
  screens: ["--artifact"],
  actions: ["--artifact"],
  device: [],
  init: ["--out"],
  hbcproj: [],
  "ui-server": ["--port", "--hbc", "--workers"],
  "mcp-server": ["--hbc", "--llm-backend"],
  disasm: ["-o", "--function"],
  equiv: ["--timeout", "--seed", "--relax", "--first-native", "--vm", "--phase", "--horizon-ms", "--export-exec"],
  gate: ["--oracles", "--only", "--versions"],
  sweep: ["--oracles", "--only", "--versions"],
  deps: ["--out", "--sigdb", "--min-instr", "--known"],
  name: ["--store", "--hbc"],
  readability: [],
  // haiku-fixes-1214: `find-string` head (F10), `info` alias for `--info` (F7), decompile `--out` (F3).
  "find-string": ["--limit"],
  info: [],
};
/** Heads where only the help forms are safe (see the exclusions above). */
const HELP_ONLY = new Set(["gate", "sweep", "setup-vm", "download"]);
const GROUPS = ["hbcproj", "query", "project", "secrets", "name", "readability"];

interface Case { readonly argv: readonly string[] }

function buildCases(): Case[] {
  const out: Case[] = [];
  const add = (...argv: string[]): void => { out.push({ argv }); };
  // top level
  add(); add("--help"); add("-h"); add("help"); add("help", "skill"); add("help", "nosuch"); add("nosuchcmd");
  add("--version"); add("--version", "--json"); add("--list-passes"); add("--no-such-flag"); add("--info");
  add("hbcprj"); add("help", "--help");
  for (const cmd of Object.keys(VALUE_FLAGS)) {
    add(cmd, "--help"); add(cmd, "-h"); add("help", cmd);
    if (HELP_ONLY.has(cmd)) continue;
    add(cmd); add(cmd, "--no-such-flag");
    for (const f of VALUE_FLAGS[cmd] ?? []) add(cmd, f);
  }
  for (const g of GROUPS) add(g, "nosuchverb");
  for (const v of ["rewrite", "review", "agent"]) add("readability", v, "--help");
  add("name", "llm-fill", "--help");
  // validated-value errors on missing paths (deterministic E_IO / E_USAGE)
  add("disasm", "--mode", "x"); add("equiv", "--boot", "/nonexistent/a.hbc", "/nonexistent/dir", "--phase", "x");
  add("export", "/nonexistent/a.hbc", "--out", "/nonexistent/out", "--tier", "bad");
  add("decompile", "/nonexistent/a.hbc", "--module", "1");
  return out;
}

interface Result { argv: readonly string[]; status: number | null; signal: string | null; stdout: string; stderr: string }

function runOne(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...argv], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("close", (status, signal) => { clearTimeout(timer); resolve({ argv, status, signal, stdout, stderr }); });
  });
}

test("CL0: help/usage golden for every dispatchable command path", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "hbc2js-cligolden-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: join(scratch, "cache"), NO_COLOR: "1", COLUMNS: "80" };
    // linux-fix-1221: `--version --json` reports the running Node; the golden
    // must not pin the Node it was recorded under (26 on the Mac, 24 on Linux).
    const vmDir = userVmDir();
    const norm = (s: string): string => {
      let t = s;
      for (const [from, to] of [[vmDir, "<VMDIR>"], [scratch, "<TMP>"], [ROOT, "<ROOT>"], [VERSION, "<VERSION>"], [`"node":"${process.versions.node}"`, '"node":"<NODE>"']] as const) {
        t = t.split(from).join(to);
      }
      return t;
    };
    const cases = buildCases();
    const results: Result[] = new Array(cases.length);
    let next = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      for (;;) {
        const i = next++;
        if (i >= cases.length) return;
        results[i] = await runOne(cases[i]!.argv, scratch, env);
      }
    }));
    const snapshot = results.map((r) => ({ argv: r.argv, status: r.status, signal: r.signal, stdout: norm(r.stdout), stderr: norm(r.stderr) }));
    for (const r of snapshot) assert.equal(r.signal, null, `timed out/killed: ${r.argv.join(" ")}`);
    const g = checkGolden(GOLDEN, { cases: snapshot });
    assert.ok(g.matched, g.expected === null ? `no golden at ${GOLDEN}; run with UPDATE_GOLDEN=1` : "CLI help/usage output changed vs tests/golden/cli/help-usage.json (UPDATE_GOLDEN=1 only for a deliberate change)");
    assert.ok(cases.length >= 150, `only ${cases.length} cases`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
