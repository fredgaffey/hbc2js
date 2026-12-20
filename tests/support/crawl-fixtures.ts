// Composes a synthetic crawler fixture bundle (tests/fixtures/crawl/): the
// mini runtime, the arch setter, an optional mutant flag, then the app body.
// `drive` presets the scripted steps (the app bodies keep a preset, else use their own).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./paths.ts";

export type CrawlArch = "paper" | "fabric";

export function crawlFixtureSource(name: string, arch: CrawlArch, mutant?: string, drive?: readonly string[]): string {
  const dir = join(repoRoot(), "tests", "fixtures", "crawl");
  const parts = [join(dir, "lib", "mini-rn.js"), join(dir, `${name}.${arch}.js`)];
  if (mutant !== undefined) parts.push(join(dir, `${name}.mutant-${mutant}.js`));
  parts.push(join(dir, `${name}.app.js`));
  const head = drive === undefined ? "" : `globalThis.__MINI_DRIVE = ${JSON.stringify(drive)};\n`;
  return head + parts.map((p) => readFileSync(p, "utf8")).join("\n");
}
