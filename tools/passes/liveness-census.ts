// tools/passes/liveness-census.ts -- per-call-site census of the liveness
// module's answers (landing LV3 of the liveness plan; reused by LV4-LV10).
//
//   node tools/passes/liveness-census.ts [--version 99] [--bundle <x.hbc>]...
//
// Decompiles every construct fixture compiled for `--version` (default 99)
// plus each `--bundle`, with an observer set through `setLivenessObserver`
// (a module-level setter in src/passes/liveness.ts, never an env var), and
// prints one row per (call site, api): the number of queries, how many
// answered "dead" (regDeadAfter/regDeadAfterTail) or "live" (regThrowLive),
// and two differential counts against the frozen pre-item-2 oracle
// (tests/support/liveness-legacy.ts):
//   legacy=dead,new=live   the oracle had no read, the module found one
//                          (headroom: the module is stricter here)
//   legacy=live,new=dead   the oracle saw a read the module misses: a
//                          potential miscompile; a migration step that shows
//                          one on its sites stops (landing plan v2)
// For regThrowLive the oracle is its exception-edge-only set (so "dead"
// means "no exception edge reads it"). liveAfter and edit rows count queries
// only. A call site is the first stack frame outside liveness.ts.
//
// Output is file:line plus counts only (no bundle-derived names), so it is
// safe to quote in docs.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { decompile } from "../../src/decompile.ts";
import { setLivenessObserver, type LivenessQuery } from "../../src/passes/liveness.ts";
import { legacyExceptionLiveRegisters, legacyStoreLiveAfter } from "../../tests/support/liveness-legacy.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

interface Row { n: number; dead: number; legacyDeadNewLive: number; legacyLiveNewDead: number }

function site(): string {
  const frames = (new Error().stack ?? "").split("\n").slice(1);
  for (const f of frames) {
    if (f.includes("liveness-census.ts") || f.includes("src/passes/liveness.ts")) continue;
    const m = /\(?(?:file:\/\/)?([^\s()]+):(\d+):\d+\)?$/.exec(f.trim());
    if (m) return `${relative(root, m[1]!)}:${m[2]}`;
  }
  return "?";
}

/** [new answer is "dead", legacy answer is "dead"] or null (count only). */
function verdicts(q: LivenessQuery): [boolean, boolean] | null {
  switch (q.api) {
    case "regDeadAfter":
      return [q.answer as boolean, !legacyStoreLiveAfter(q.fnBody, q.list, q.i!, q.reg!)];
    case "regDeadAfterTail":
      return [q.answer as boolean, !legacyStoreLiveAfter(q.fnBody, q.list, -1, q.reg!, q.tail)];
    case "regThrowLive":
      return [!(q.answer as boolean), !legacyExceptionLiveRegisters(q.fnBody, q.list).has(q.reg!)];
    default:
      return null;
  }
}

export function census(inputs: readonly { name: string; bytes: Uint8Array }[]): Map<string, Row> {
  const rows = new Map<string, Row>();
  const prev = setLivenessObserver((q) => {
    const key = `${site()} ${q.api}`;
    let r = rows.get(key);
    if (r === undefined) rows.set(key, (r = { n: 0, dead: 0, legacyDeadNewLive: 0, legacyLiveNewDead: 0 }));
    r.n++;
    const v = verdicts(q);
    if (v === null) return;
    const [nowDead, legacyDead] = v;
    if (nowDead) r.dead++;
    if (legacyDead && !nowDead) r.legacyDeadNewLive++;
    if (!legacyDead && nowDead) r.legacyLiveNewDead++;
  });
  try {
    for (const { bytes } of inputs) {
      try {
        decompile(bytes, { resolveV98Ambiguity: true });
      } catch {
        // a decompile failure is not the census's business
      }
    }
  } finally {
    setLivenessObserver(prev);
  }
  return rows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let version = 99;
  const bundles: string[] = [];
  for (let k = 0; k < args.length; k++) {
    if (args[k] === "--version") version = Number(args[++k]);
    else if (args[k] === "--bundle") bundles.push(args[++k]!);
    else throw new Error(`unknown argument ${args[k]}`);
  }
  const dir = join(root, "tests/fixtures/constructs");
  const inputs = readdirSync(dir).sort().filter((n) => existsSync(join(dir, n, `v${version}.hbc`))).map((n) => ({ name: n, bytes: readFileSync(join(dir, n, `v${version}.hbc`)) }));
  for (const b of bundles) inputs.push({ name: b, bytes: readFileSync(b) });
  const t0 = performance.now();
  const rows = census(inputs);
  console.log(`liveness census: ${inputs.length} inputs (v${version} constructs${bundles.length ? ` + ${bundles.length} bundle(s)` : ""}), ${Math.round(performance.now() - t0)} ms`);
  console.log("site api | queries dead legacy=dead,new=live legacy=live,new=dead");
  for (const [k, r] of [...rows].sort()) console.log(`${k} | ${r.n} ${r.dead} ${r.legacyDeadNewLive} ${r.legacyLiveNewDead}`);
  if (rows.size === 0) console.log("(no liveness-module queries)");
}
