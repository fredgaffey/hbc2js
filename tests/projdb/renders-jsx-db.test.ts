// Stubbed-empty sweep M1: the DB-backed read paths hard-coded
// `rendersJsx: false` for every function and module, so a `.hbcproj` artifact
// reported "not a component" for everything. The value is derived from the
// call rows alone (spec 10 §2.1/§2.6 predicate), which the DB stores in
// `ix_calls`, so the DB form must agree with the IndexRows it was written from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndexRows } from "../../src/artifact/index-rows.ts";
import { openProjectDb } from "../../src/projdb/db.ts";
import { initProjectDb } from "../../src/projdb/ix-write.ts";
import { openProjectDbReadonly, loadIndexRowsFromDb } from "../../src/projdb/artifact-read.ts";
import { listModules } from "../../src/ui-server/list.ts";
import { cachedSplitProject as splitProject } from "../support/decompiled.ts";
import { repoRoot } from "../support/paths.ts";

const FIXTURE_HBC = join(repoRoot(), "tests", "fixtures", "constructs", "59-jsx-runtime-calls", "v96.hbc");
const bytes = readFileSync(FIXTURE_HBC);
const split = splitProject(bytes, {});
const rows = buildIndexRows({ bytes, splitResult: split, passes: {}, strictEnv: false, form: "flat" });

const dbDir = mkdtempSync(join(tmpdir(), "hbc2js-renders-jsx-db-"));
const db = openProjectDb(join(dbDir, "project.hbcproj"));
initProjectDb(db, rows, { actorWho: "test" });
db.close();
test.after(() => rmSync(dbDir, { recursive: true, force: true }));

test("DB-backed rendersJsx agrees with the IndexRows for every function and module", () => {
  assert.ok(rows.functionRows.some((f) => f.rendersJsx), "fixture must render JSX for this test to mean anything");
  const rdb = openProjectDbReadonly(dbDir);
  let back;
  try {
    back = loadIndexRowsFromDb(rdb);
  } finally {
    rdb.close();
  }
  const fnJsx = (fs: readonly { fn: number; rendersJsx: boolean }[]): [number, boolean][] => fs.map((f) => [f.fn, f.rendersJsx]);
  assert.deepEqual(fnJsx(back.functionRows), fnJsx(rows.functionRows));
  const modJsx = (ms: readonly { id: number; rendersJsx: boolean }[]): [number, boolean][] => ms.map((m) => [m.id, m.rendersJsx]);
  assert.deepEqual(modJsx(back.modulesIndex.modules), modJsx(rows.modulesIndex.modules));
  assert.deepEqual(modJsx(listModules(dbDir).rows), modJsx(rows.modulesIndex.modules));
});
