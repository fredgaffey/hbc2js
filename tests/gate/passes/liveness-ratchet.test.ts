// Landing LV1 of the liveness plan, sentinel (d): rungs migrate to the
// liveness module (src/passes/liveness.ts via ../ast.ts) one landing at a
// time. Two counters over the rung directories (src/passes/<rung>/*.ts),
// each pinned to a checked-in number that only goes down: private
// liveness-shaped helper definitions, and imports of the legacy liveness
// exports of src/passes/ast.ts. A migration that lowers a count lowers the
// pin in the same commit; a new private walk or legacy import fails here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const PRIVATE_HELPERS = 26;
const LEGACY_IMPORTS = 39;

const LEGACY = [
  "exceptionLiveRegisters", "continuationAfter", "liveOnEntry", "storeLiveAfter", "newlyLiveOnEntry",
  "droppedExceptionLiveWrite", "exceptionLiveDeletion", "deletedStoreLive", "registerUses",
  "registerUsesIfMemoised", "noteRegisterUsesSplice",
  // Added on main after LV1 (critique-liveness 3): legacy entry points too.
  "hoistCrossesLiveThrow", "handlerEndsAbruptly", "leavesEarly",
];

function rungFiles(): { path: string; src: string }[] {
  const root = join(repoRoot(), "src/passes");
  const out: { path: string; src: string }[] = [];
  for (const d of readdirSync(root).sort()) {
    const dir = join(root, d);
    if (!statSync(dir).isDirectory()) continue;
    for (const f of readdirSync(dir).sort()) if (f.endsWith(".ts")) out.push({ path: `${d}/${f}`, src: readFileSync(join(dir, f), "utf8") });
  }
  return out;
}

function counts(): { helpers: string[]; imports: string[] } {
  const helpers: string[] = [];
  const imports: string[] = [];
  for (const { path, src } of rungFiles()) {
    for (const m of src.matchAll(/function (\w*(?:dead|Dead|live|Live)\w*)\(/g)) helpers.push(`${path}:${m[1]}`);
    for (const m of src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"\.\.\/ast\.ts"/g)) {
      for (const raw of m[1]!.split(",")) {
        const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!;
        if (LEGACY.includes(name)) imports.push(`${path}:${name}`);
      }
    }
  }
  return { helpers, imports };
}

test("liveness ratchet: rung-private liveness helpers and legacy liveness imports only go down", () => {
  const { helpers, imports } = counts();
  console.log(`liveness ratchet: ${helpers.length} private helpers, ${imports.length} legacy imports`);
  assert.ok(helpers.length <= PRIVATE_HELPERS, `new rung-private liveness helper (use regDeadAfter from ../ast.ts):\n${helpers.join("\n")}`);
  assert.ok(imports.length <= LEGACY_IMPORTS, `new legacy liveness import (use the liveness module):\n${imports.join("\n")}`);
  assert.equal(helpers.length, PRIVATE_HELPERS, "helpers went down: lower PRIVATE_HELPERS to the new count");
  assert.equal(imports.length, LEGACY_IMPORTS, "imports went down: lower LEGACY_IMPORTS to the new count");
});

// critique-liveness 5.6: the module's test knobs (strict mode, the stray
// counter) are not rung API; tests import them from src/passes/liveness.ts.
test("liveness: the test switches are not re-exported through the rung facade (ast.ts)", async () => {
  const facade = await import("../../../src/passes/ast.ts");
  for (const k of ["setLivenessStrict", "livenessStrayQueries", "resetLivenessStrayQueries", "LivenessUnknownList"]) assert.ok(!(k in facade), `ast.ts re-exports test switch ${k}`);
  for (const k of ["regDeadAfter", "regDeadAfterTail", "liveAfter", "regThrowLive", "edit", "uses"]) assert.ok(k in facade, `ast.ts must re-export ${k}`);
});
