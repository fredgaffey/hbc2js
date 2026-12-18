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
import { directImports as directIn, helperDefs, legacyImports, negThrowLiveUses } from "../../support/liveness-scan.ts";

// LV3 (prelanding-liveness 4): the counter now also sees arrow / function-
// expression helpers and the odd names (unreadAfter, readAfterEnclosingHandler,
// tryDA, rewrittenLater) and reads legacy names through `import * as` and
// `export {..} from`: 26 -> 36 helpers. LV4 then migrated 6 rung sites to
// regThrowLive: legacy imports 39 -> 34 (helpers stay 36 under the new
// scanner). Re-pinned, not a regression.
// integrate-1218: 34 -> 35 on the combined tree (the branches merged with
// LV3/LV4 add one legacy import the LV4 migration predates).
const PRIVATE_HELPERS = 36;
const LEGACY_IMPORTS = 35;
// prelanding-liveness 4: rungs reach liveness only through ../ast.ts (D12a).
// Any import of ../ast-{children,walk,sites,uses,defuse}.ts or ../liveness.ts (named, `* as`, re-export,
// dynamic) bypasses LEGACY_IMPORTS; pinned at 0.
const DIRECT_IMPORTS = 0;
// prelanding-liveness 5: `!regThrowLive(` is "dead on the exception edge
// only", an edge-subset answer; each use must sit next to the site's own
// normal-path proof. Counted over all of src/passes; only goes down unless a
// migration reviews the new site and raises it with the reason.
// LV3+4 merge: 1 (object-literal-arg deadAfterUse, paired with rewrittenLater,
// D-a's normal-path proof) -> 3: the new scanner also counts two positive
// bail-outs inside `.some(...)` arrow callbacks (array-literal/check.ts:119,
// match.ts:483): it treats a call as positive only right after `if (`, `||` or
// `&&`, so these are false positives; each temp already passed unreadAfter /
// deadAfter (normal-path proof). The third site, object-literal-arg/match.ts,
// is a real negation with rewrittenLater in the same condition.
const NEG_THROW_LIVE = 3;

const LEGACY = [
  "exceptionLiveRegisters", "continuationAfter", "liveOnEntry", "storeLiveAfter", "newlyLiveOnEntry",
  "droppedExceptionLiveWrite", "exceptionLiveDeletion", "deletedStoreLive", "registerUses",
  "registerUsesIfMemoised", "noteRegisterUsesSplice",
  // Added on main after LV1 (critique-liveness 3): legacy entry points too.
  "hoistCrossesLiveThrow", "handlerEndsAbruptly", "leavesEarly",
];

/** Every .ts file under src/passes/<rung>/, at any depth. */
function rungFiles(): { path: string; src: string }[] {
  const root = join(repoRoot(), "src/passes");
  const out: { path: string; src: string }[] = [];
  const visit = (rel: string): void => {
    for (const f of readdirSync(join(root, rel)).sort()) {
      const p = `${rel}/${f}`;
      if (statSync(join(root, p)).isDirectory()) visit(p);
      else if (f.endsWith(".ts")) out.push({ path: p, src: readFileSync(join(root, p), "utf8") });
    }
  };
  for (const d of readdirSync(root).sort()) if (statSync(join(root, d)).isDirectory()) visit(d);
  return out;
}

/** Rung imports of the liveness internals behind the facade. */
function directImports(): string[] {
  const out: string[] = [];
  for (const { path, src } of rungFiles()) for (const m of directIn(src)) out.push(`${path}: ${m}`);
  return out;
}

/** `regThrowLive` uses read as "dead" anywhere under src/passes: `!call`,
 *  `=== false`, stored then negated, ternaries, aliases (review-livefix F6;
 *  see negThrowLiveUses in tests/support/liveness-scan.ts). */
function negThrowLive(): string[] {
  const out: string[] = [];
  const root = join(repoRoot(), "src/passes");
  const files = [...readdirSync(root).filter((f) => f.endsWith(".ts")).map((f) => ({ path: f, src: readFileSync(join(root, f), "utf8") })), ...rungFiles()];
  for (const { path, src } of files) for (const u of negThrowLiveUses(src)) out.push(`${path}: ${u}`);
  return out;
}

test("liveness ratchet: no rung imports ../ast-walk.ts (or its split siblings) or ../liveness.ts directly; !regThrowLive uses pinned", () => {
  const direct = directImports();
  const neg = negThrowLive();
  console.log(`liveness ratchet: ${direct.length} direct internal imports, ${neg.length} !regThrowLive uses`);
  assert.equal(direct.length, DIRECT_IMPORTS, `rungs import liveness through ../ast.ts only:\n${direct.join("\n")}`);
  assert.ok(neg.length <= NEG_THROW_LIVE, `new !regThrowLive( use (exception-edge-only "dead"; pair it with the normal-path proof and raise NEG_THROW_LIVE with the reason):\n${neg.join("\n")}`);
  assert.equal(neg.length, NEG_THROW_LIVE, "!regThrowLive uses went down: lower NEG_THROW_LIVE");
});

function counts(): { helpers: string[]; imports: string[] } {
  const helpers: string[] = [];
  const imports: string[] = [];
  for (const { path, src } of rungFiles()) {
    for (const n of helperDefs(src)) helpers.push(`${path}:${n}`);
    for (const n of legacyImports(src, LEGACY)) imports.push(`${path}:${n}`);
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
  for (const k of ["setLivenessStrict", "livenessStrayQueries", "resetLivenessStrayQueries", "LivenessUnknownList", "livenessStrictThrows", "setLivenessObserver", "setLivenessFrame", "livenessFramedQueries"]) assert.ok(!(k in facade), `ast.ts re-exports test switch ${k}`);
  for (const k of ["regDeadAfter", "regDeadAfterTail", "liveAfter", "regThrowLive", "edit", "uses"]) assert.ok(k in facade, `ast.ts must re-export ${k}`);
});
