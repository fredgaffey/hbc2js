// cli-heads: help
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HelpTopicError, isHelpTopic, loadHelpTopic } from "../../mcp/help.ts";
import { spawnSync } from "node:child_process";
import { packageRoot } from "../shared/paths.ts";
import { COMMAND_HELP } from "../usage.ts";

export function runHelpCmd(argv: readonly string[], helpCommands: readonly string[]): number {
  const topic = argv.find((a) => !a.startsWith("-"));
  if (topic === "skill") {
    const skill = join(packageRoot(), ".claude", "skills", "hbc2js", "SKILL.md");
    process.stdout.write(`${readFileSync(skill, "utf8").trim()}\n`);
    return 0;
  }
  // `help <command>`: the same text as "<command> --help" (one source of truth).
  if (topic !== undefined && !isHelpTopic(topic) && Object.hasOwn(COMMAND_HELP, topic)) {
    process.stdout.write(`${COMMAND_HELP[topic]}\n`);
    return 0;
  }
  if (topic !== undefined && !isHelpTopic(topic) && helpCommands.includes(topic)) {
    const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1] as string, topic, "--help"], { stdio: "inherit" });
    return r.status ?? 3;
  }
  try {
    process.stdout.write(`${loadHelpTopic(topic)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof HelpTopicError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    throw e;
  }
}
