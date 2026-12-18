// cli-heads: hbcproj
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { openProjectDb } from "../../projdb/db.ts";
import { exportProject } from "../../projdb/export.ts";
import { rebuildProject } from "../../projdb/rebuild.ts";
import { verifyProject } from "../../projdb/verify.ts";
import { adoptShard, allShardPaths, classifyThreeWay, diffShard, restoreShard } from "../../projdb/threeway.ts";
import { installPreCommitHook } from "../../projdb/hooks.ts";
import { flagValue } from "../shared/args.ts";

// ---------------------------------------------------------------------------
// `hbc2js hbcproj export <project.hbcproj>` — docs/specs/18-project-storage-
// integrity.md §9 `export` verb, §R4 implementation-plan step 0.
// ---------------------------------------------------------------------------

/** `hbc2js hbcproj export <project.hbcproj>`: materialises `analysis/` +
 *  `log/` alongside the given `.hbcproj` DB file (§6 step 3, `src/projdb/
 *  export.ts`). `export`/`rebuild`/`verify`/`status`/`diff`/`adopt`/
 *  `restore` are implemented (§R4 steps 0-3, `src/projdb/threeway.ts` for
 *  the last four); `init` (a separate command, `runInit` above) already
 *  covers §9's project-creation verb. */
export function runHbcproj(argv: readonly string[]): number {
  const verb = argv[0];
  if (verb === "install-hooks") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj install-hooks <project.hbcproj> [--force]   (re)install the pre-commit hook that blocks committing un-adopted state (docs/specs/18-project-storage-integrity.md §11); " +
          "`init` already does this best-effort — use this to retry once the project is inside a git working tree, or after a hook shape upgrade\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj install-hooks: ${dbFile} does not exist\n`);
      return 2;
    }
    const result = installPreCommitHook(dirname(dbFile), resolve(process.argv[1] ?? "hbc2js"), { force: argv.includes("--force") });
    if (!result.installed) {
      process.stderr.write(`hbc2js hbcproj install-hooks: ${result.reason}\n`);
      return 1;
    }
    process.stdout.write(`hbc2js hbcproj install-hooks: installed ${result.hookPath}\n`);
    return 0;
  }
  if (verb === "export") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj export <project.hbcproj>   materialise analysis/ + log/ shards from the DB (docs/specs/18-project-storage-integrity.md §6 step 0)\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj export: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const result = exportProject(db, dirname(dbFile));
      process.stdout.write(`hbc2js hbcproj export: wrote ${result.written.length} shard(s), ${result.unchanged.length} unchanged (no-op)\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj export: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "rebuild") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj rebuild <project.hbcproj>   regenerate the DB's annotation state from analysis/ + log/ (docs/specs/18-project-storage-integrity.md §6 step 1); " +
          "the target must be a FRESH db (no prior revisions/log rows — append-only, cannot be wiped in place)\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    const projectDir = dirname(dbFile);
    if (!existsSync(projectDir)) {
      process.stderr.write(`hbc2js hbcproj rebuild: ${projectDir} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile); // creates a fresh schema if dbFile doesn't exist yet (the recovery case, §8)
    try {
      const result = rebuildProject(db, projectDir);
      process.stdout.write(
        `hbc2js hbcproj rebuild: restored ${result.activeWritten} active record(s), ${result.revisionsWritten} revisions row(s), ${result.logEntriesWritten} log row(s)` +
          (result.warnings.length > 0 ? `, ${result.warnings.length} warning(s):\n${result.warnings.map((w) => `  - ${w}`).join("\n")}\n` : "\n"),
      );
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj rebuild: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "verify") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj verify <project.hbcproj> [--full]   check shard content-hashes + the log/ hash chain, classifying any divergence as lag or a hand edit (docs/specs/18-project-storage-integrity.md §8/§9); " +
          "--full additionally re-runs the DB<->shards agreement and rebuild round-trip validators (§R3) and re-validates every readability transaction's proof and origins (docs/specs/28-llm-readability.md §9.5)\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj verify: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const result = verifyProject(db, dirname(dbFile), { full: argv.includes("--full") });
      for (const s of result.shards) if (s.status !== "ok") process.stdout.write(`${s.status}: ${s.path}${s.detail !== undefined ? ` — ${s.detail}` : ""}\n`);
      for (const c of result.logChain) if (!c.ok) process.stdout.write(`log-chain-broken: ${c.path}${c.detail !== undefined ? ` — ${c.detail}` : ""}\n`);
      if (result.full !== undefined) {
        for (const d of result.full.detail) process.stdout.write(`full: ${d}\n`);
        process.stdout.write(`full: round-trip=${result.full.roundTrip ? "ok" : "FAIL"} db-shards-agree=${result.full.dbShardsAgree ? "ok" : "FAIL"}\n`);
        process.stdout.write(
          `full: readability-transactions=${result.full.readability.checked} checked, ${result.full.readability.problems.length === 0 ? "proofs + origins ok" : `${result.full.readability.problems.length} PROBLEM(S)`}\n`,
        );
      }
      process.stdout.write(`hbc2js hbcproj verify: ${result.shards.length} shard(s) checked, ${result.logChain.length} log file(s) checked — ${result.ok ? "OK" : "FAILED"}\n`);
      return result.ok ? 0 : 1;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj verify: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "status") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj status <project.hbcproj>   classify every analysis/ shard clean/lag/hand-edit/conflict against the db (docs/specs/18-project-storage-integrity.md §10)\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj status: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const shards = classifyThreeWay(db, dirname(dbFile));
      for (const s of shards) process.stdout.write(`${s.status}: ${s.path}${s.detail !== undefined ? ` — ${s.detail}` : ""}\n`);
      const counts = { clean: 0, lag: 0, "hand-edit": 0, conflict: 0, "corrupt-json": 0 } as Record<string, number>;
      for (const s of shards) counts[s.status] = (counts[s.status] ?? 0) + 1;
      process.stdout.write(`hbc2js hbcproj status: ${shards.length} shard(s) — clean=${counts.clean} lag=${counts.lag} hand-edit=${counts["hand-edit"]} conflict=${counts.conflict} corrupt-json=${counts["corrupt-json"]}\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj status: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "diff") {
    const dbFile = argv.slice(1).find((a) => !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj diff <project.hbcproj> [shard-path...]   show the content difference between changed shards and what the db would currently produce (docs/specs/18-project-storage-integrity.md §10); defaults to every non-clean shard\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj diff: ${dbFile} does not exist\n`);
      return 2;
    }
    const db = openProjectDb(dbFile);
    try {
      const projectDir = dirname(dbFile);
      const requested = argv.slice(1).filter((a) => !a.startsWith("-") && a !== dbFile);
      const targets = requested.length > 0 ? requested : classifyThreeWay(db, projectDir).filter((s) => s.status !== "clean").map((s) => s.path);
      if (targets.length === 0) {
        process.stdout.write("hbc2js hbcproj diff: every shard is clean — nothing to diff\n");
        return 0;
      }
      for (const path of targets) process.stdout.write(diffShard(db, path));
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj diff: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "adopt") {
    const dbFile = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write(
        "hbc2js hbcproj adopt <project.hbcproj> (<shard-path>|--all) [--force] [--who <name>]   fold a hand-edited shard into the db, exactly like an MCP write, and re-lock it (docs/specs/18-project-storage-integrity.md §10); rejects a shard that fails validation or is a --force-less conflict\n",
      );
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj adopt: ${dbFile} does not exist\n`);
      return 2;
    }
    const rest = argv.slice(1).filter((a) => a !== dbFile);
    const force = rest.includes("--force");
    const whoIdx = rest.indexOf("--who");
    const who = flagValue(rest, "--who") ?? "hbcproj-cli";
    // `whoIdx === -1` (no `--who` given) must not filter out index 0 — the
    // naive `i !== whoIdx + 1` check does exactly that (`-1 + 1 === 0`),
    // silently dropping a lone shard-path argument and turning `hbcproj
    // adopt <db> <shard>` into "no shard given" (found via
    // tests/gate/cli/hbcproj-hooks.test.ts, which — unlike the other adopt
    // tests — calls adopt without `--who`).
    const explicit = rest.filter((a, i) => a !== "--all" && a !== "--force" && (whoIdx === -1 || (i !== whoIdx && i !== whoIdx + 1)));
    const db = openProjectDb(dbFile);
    try {
      const projectDir = dirname(dbFile);
      const targets = rest.includes("--all") ? allShardPaths(projectDir) : explicit;
      if (targets.length === 0) {
        process.stdout.write("hbc2js hbcproj adopt: no shard given — pass a shard path or --all\n");
        return 2;
      }
      let failures = 0;
      for (const path of targets) {
        const result = adoptShard(db, projectDir, path, { source: "human", who }, { force });
        if (result.ok) process.stdout.write(`adopted: ${path} (${result.rids?.length ?? 0} write(s))\n`);
        else {
          failures++;
          process.stdout.write(`rejected: ${path} — ${result.reason}\n`);
        }
      }
      process.stdout.write(`hbc2js hbcproj adopt: ${targets.length - failures}/${targets.length} shard(s) adopted\n`);
      return failures > 0 ? 1 : 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj adopt: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  if (verb === "restore") {
    const dbFile = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (argv.includes("--help") || dbFile === undefined) {
      process.stdout.write("hbc2js hbcproj restore <project.hbcproj> (<shard-path>|--all)   discard a hand edit / catch up a lagging shard by re-materialising it from the db (docs/specs/18-project-storage-integrity.md §10)\n");
      return argv.includes("--help") ? 0 : 2;
    }
    if (!existsSync(dbFile)) {
      process.stderr.write(`hbc2js hbcproj restore: ${dbFile} does not exist\n`);
      return 2;
    }
    const rest = argv.slice(1).filter((a) => a !== dbFile);
    const explicit = rest.filter((a) => a !== "--all");
    const db = openProjectDb(dbFile);
    try {
      const projectDir = dirname(dbFile);
      const targets = rest.includes("--all") ? allShardPaths(projectDir) : explicit;
      if (targets.length === 0) {
        process.stdout.write("hbc2js hbcproj restore: no shard given — pass a shard path or --all\n");
        return 2;
      }
      for (const path of targets) {
        const result = restoreShard(db, projectDir, path);
        process.stdout.write(`restored: ${path}${result.deleted === true ? " (deleted — no live db content for this shard)" : ""}\n`);
      }
      process.stdout.write(`hbc2js hbcproj restore: ${targets.length} shard(s) restored\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`hbc2js hbcproj restore: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      db.close();
    }
  }
  process.stderr.write(`hbc2js hbcproj: unknown or unimplemented verb ${verb ?? "(none)"} — only 'export'/'rebuild'/'verify'/'status'/'diff'/'adopt'/'restore'/'install-hooks' are implemented (docs/specs/18-project-storage-integrity.md §R4 steps 0-4)\n`);
  return 2;
}
