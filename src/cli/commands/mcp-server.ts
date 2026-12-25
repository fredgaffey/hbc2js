// cli-heads: mcp-server
import { existsSync } from "node:fs";
import { openProjectDb } from "../../projdb/db.ts";
import { AI_FLAG, aiRefusal } from "../../readability/backends.ts";
import { buildReadabilityCtx } from "../../ui-server/server.ts";
import { dbPath as projectDbPath } from "../../projdb/artifact-read.ts";
import { McpContext } from "../../mcp/context.ts";
import { buildToolTable, serveMcpStdio } from "../../mcp/server.ts";
import { flagValue } from "../shared/args.ts";

function tryOpenProjectDb(path: string) {
  try {
    return openProjectDb(path);
  } catch {
    return undefined;
  }
}

export function runMcpServer(argv: readonly string[]): number {
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write("Usage: hbc2js mcp-server <project> [--hbc <bundle.hbc>] [--ai] [--llm-backend <id>]\n");
    return argv.includes("--help") ? 0 : 2;
  }
  const hbc = flagValue(argv, "--hbc");
  const llmBackend = flagValue(argv, "--llm-backend");
  const ai = argv.includes(AI_FLAG);
  const refusal = aiRefusal(llmBackend, process.env, ai);
  if (refusal !== undefined) {
    process.stderr.write(`hbc2js mcp-server: ${refusal}\n`);
    return 2;
  }
  const resourcesOpts = hbc !== undefined ? { hbc } : {};
  // Opened (and migrated, `tryOpenProjectDb` -> `openProjectDb` ->
  // `migrateProjectDb`) BEFORE `McpContext` below, same ordering fix and
  // same reason as `startUiServer` (docs/BUGS.md 2026-09-18
  // `ix_module_dep_kind` row): `McpContext`'s `ArtifactService` opens the
  // same file read-only, which cannot migrate it.
  const dbFilePath = projectDbPath(projectDir);
  const db = existsSync(dbFilePath) ? tryOpenProjectDb(dbFilePath) : undefined;
  const mcp = new McpContext(projectDir, resourcesOpts);
  const readabilityCtx = buildReadabilityCtx(db, projectDir, {
    projectDir,
    ...(hbc !== undefined ? { hbc } : {}),
    ...(llmBackend !== undefined ? { llmBackend } : {}),
    ...(ai ? { ai: true } : {}),
  });
  const table = buildToolTable(mcp, readabilityCtx?.context);
  serveMcpStdio(table, process.stdin, process.stdout, { exitOnClose: true });
  return 0;
}
