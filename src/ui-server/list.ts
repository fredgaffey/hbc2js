// src/ui-server/list.ts — docs/specs/22-ui-mvp.md §3 `src/ui-server/` layer.
//
// Two small "walk everything" list helpers the UI needs (`/api/modules`,
// `/api/functions`) that `src/mcp/resources.ts` deliberately does not carry
// (spec 17 §14 cut whole-graph/whole-catalogue reads; this ui-server layer
// is allowed to add its OWN bounded list on top, per this task's brief —
// "add a small list method to your own layer, NOT to resources.ts"). Both
// stay honest about the two artifact backings (`.hbcproj` DB vs `index/
// *.jsonl`) the same way `ArtifactService`'s own constructor does, without
// duplicating its private parsing: DB-backed queries the same `ix_modules`/
// `ix_module_deps` tables `loadIndexRowsFromDb` (`src/projdb/artifact-read.ts`)
// builds its `modulesIndex` from, JSONL-backed reads the same
// `index/modules.json` file `ArtifactService` reads.
import { siblingWorkerPath } from "../util/worker-path.ts";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ArtifactService, FnSummary } from "../artifact/service.ts";
import type { McpResources } from "../mcp/resources.ts";
import type { DepEdge, ModuleEntry, ModulesIndex } from "../artifact/schema.ts";
import { hasProjectDb, openProjectDbReadonly, dbPath } from "../projdb/artifact-read.ts";
import type { ProjectService } from "../project/service.ts";
import type { LeadsWorkerMessage } from "../workers/leads-worker.ts";
import { JSX_FACTORY_NAMES } from "../artifact/semantic-walk.ts";

export const CAP_MODULES = 20_000;

export interface ModuleListResult {
  readonly rows: readonly ModuleEntry[];
  readonly total: number;
  readonly truncated: boolean;
}

/** Cache entry for {@link listModules}, stamped with the artifact file it was
 *  read from so a re-decompiled (or written-to) project is never served from
 *  a stale answer — see {@link listModules}'s own note. */
interface ModuleListCacheEntry {
  readonly stamp: string;
  readonly result: ModuleListResult;
}

const modulesCache = new Map<string, ModuleListCacheEntry>();

/** `mtime:size` of the file the module list comes from — cheap enough to
 *  `stat` on every request, and it changes whenever the artifact does.
 *  A file we cannot stat stamps as `"none"`, which is stable, so a missing
 *  file still errors in the read below rather than here. */
function fileStamp(file: string): string {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "none";
  }
}

function modulesFromDb(artifactDir: string): readonly ModuleEntry[] {
  const db = openProjectDbReadonly(artifactDir);
  try {
    const rows = db.prepare("SELECT id, file, factory_fn, segment FROM ix_modules ORDER BY id").all() as {
      id: number;
      file: string;
      factory_fn: number | null;
      segment: number;
    }[];
    // MIGRATION 7 (reconstruction lane item 5): `ix_module_dep_kind` carries
    // each `(id,ord)` row's eager/lazy classification + call site, keyed the
    // same as `ix_module_deps`; a row with none (pre-migration DB, or a dep
    // the writer could not classify) reads as the same `eager`+`site:null`
    // default `buildModulesIndex` uses (`v_json_module_dep_edges`'s own
    // `COALESCE`, mirrored here).
    const depKindByKey = new Map<string, { kind: "eager" | "lazy"; site: { fn: number; ord: number } | null }>();
    for (const k of db.prepare("SELECT id, ord, kind, site_fn, site_ord FROM ix_module_dep_kind").all() as { id: number; ord: number; kind: "eager" | "lazy"; site_fn: number | null; site_ord: number | null }[]) {
      depKindByKey.set(`${k.id}:${k.ord}`, { kind: k.kind, site: k.site_fn === null || k.site_ord === null ? null : { fn: k.site_fn, ord: k.site_ord } });
    }
    const depsById = new Map<number, DepEdge[]>();
    for (const d of db.prepare("SELECT id, ord, dep FROM ix_module_deps ORDER BY id, ord").all() as { id: number; ord: number; dep: number }[]) {
      const classified = depKindByKey.get(`${d.id}:${d.ord}`);
      const edge: DepEdge = { id: d.dep, kind: classified?.kind ?? "eager", site: classified?.site ?? null };
      const list = depsById.get(d.id);
      if (list === undefined) depsById.set(d.id, [edge]);
      else list.push(edge);
    }
    // `rendersJsx`: the same derivation `loadIndexRowsFromDb` uses (a module
    // renders JSX iff a function it owns has a JSX-factory call row), as one
    // narrow query instead of loading every call row.
    const names = [...JSX_FACTORY_NAMES];
    const marks = names.map(() => "?").join(",");
    const jsxModules = new Set<number>(
      (
        db
          .prepare(
            `SELECT DISTINCT f.module AS module FROM ix_calls c JOIN ix_functions f ON f.fn = c.caller
             WHERE f.module IS NOT NULL AND ((c.kind = 'method' AND c.via IN (${marks})) OR (c.kind = 'global' AND c.callee IN (${marks})))`,
          )
          .all(...names, ...names.map((n) => `g:${n}`)) as { module: number }[]
      ).map((r) => r.module),
    );
    return rows.map((m) => ({ id: m.id, file: m.file, factoryFn: m.factory_fn, deps: depsById.get(m.id) ?? [], segment: m.segment, rendersJsx: jsxModules.has(m.id) }));
  } finally {
    db.close();
  }
}

/** The module catalogue, cached for as long as the artifact file it was read
 *  from is untouched. `ModulesIndex` is `renderIndependent: true` — no name,
 *  comment, tag or finding a write tool records can change a row here — so
 *  the only thing that can invalidate it is the artifact itself changing,
 *  which the `mtime:size` stamp catches (a write to `project.hbcproj` bumps
 *  its mtime, so a rename over-invalidates rather than under-invalidates;
 *  the re-read is two small queries now, not the whole index). */
export function listModules(artifactDir: string): ModuleListResult {
  const fromDb = hasProjectDb(artifactDir);
  const file = fromDb ? dbPath(artifactDir) : join(artifactDir, "index", "modules.json");
  const stamp = fileStamp(file);
  const hit = modulesCache.get(artifactDir);
  if (hit !== undefined && hit.stamp === stamp) return hit.result;
  const modules: readonly ModuleEntry[] = fromDb
    ? modulesFromDb(artifactDir)
    : (JSON.parse(readFileSync(file, "utf8")) as ModulesIndex).modules;
  const result: ModuleListResult = {
    rows: modules.slice(0, CAP_MODULES),
    total: modules.length,
    truncated: modules.length > CAP_MODULES,
  };
  modulesCache.set(artifactDir, { stamp, result });
  return result;
}

const LEADS_WORKER_URL = siblingWorkerPath("../workers/leads-worker", import.meta.url);

const leadsCache = new WeakMap<ArtifactService, ReturnType<McpResources["leads"]>>();
const leadsComputing = new WeakSet<ArtifactService>();

const LEADS_PLACEHOLDER: ReturnType<McpResources["leads"]> = { groups: [], total: 0, truncated: false, computing: true };

function runLeadsWorker(artifactDir: string): Promise<ReturnType<McpResources["leads"]>> {
  return new Promise((resolvePromise, rejectPromise) => {
    let worker: Worker;
    try {
      worker = new Worker(LEADS_WORKER_URL, { workerData: { artifactDir } });
    } catch (err) {
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    worker.once("message", (msg: LeadsWorkerMessage) => {
      void worker.terminate();
      if (msg.ok) resolvePromise(msg.result);
      else rejectPromise(new Error(msg.error));
    });
    worker.once("error", (err) => rejectPromise(err));
  });
}

/** Never blocks: a fresh artifact returns the `computing: true` placeholder
 *  while the worker runs in the background; once it settles, every later
 *  call for the SAME artifact returns the identical (`===`) cached object,
 *  matching `segregation()`'s own settled-cache contract.
 *
 *  A worker failure (spawn error, throw, `ok:false`) settles to an empty
 *  result carrying `error`, never a plain "zero leads". That error answer is
 *  served once; the next request drops it and starts a fresh worker, so a
 *  transient failure is not cached for the server's lifetime. `run` is the
 *  worker seam (tests inject a failing one). */
export function listLeads(
  resources: McpResources,
  artifactDir: string,
  run: (artifactDir: string) => Promise<ReturnType<McpResources["leads"]>> = runLeadsWorker,
): ReturnType<McpResources["leads"]> {
  const hit = leadsCache.get(resources.artifact);
  if (hit !== undefined) {
    // A failure is reported once, then forgotten, so the next request retries.
    if (hit.error !== undefined) leadsCache.delete(resources.artifact);
    return hit;
  }
  if (!leadsComputing.has(resources.artifact)) {
    leadsComputing.add(resources.artifact);
    const artifact = resources.artifact;
    void run(artifactDir)
      .then((result) => leadsCache.set(artifact, result))
      .catch((err: unknown) =>
        leadsCache.set(artifact, { groups: [], total: 0, truncated: false, error: err instanceof Error ? err.message : String(err) }),
      )
      .finally(() => leadsComputing.delete(artifact));
  }
  return LEADS_PLACEHOLDER;
}

const FUNCTIONS_PAGE_CAP = 50;
export const FUNCTIONS_PAGE_MAX = 1000;

export interface FunctionListRow {
  readonly fn: number;
  readonly name: string | null;
  readonly size: number | null;
  readonly module: number | null;
}

export interface FunctionListPage {
  readonly rows: readonly FunctionListRow[];
  readonly total: number;
  readonly truncated: boolean;
  readonly nextCursor: number | null;
}

/** Clamps a caller-supplied `?limit=` into `[1, FUNCTIONS_PAGE_MAX]`,
 *  falling back to the default page size for anything absent or not a
 *  positive integer (never a 400 — an odd `limit` is just ignored). */
export function clampFunctionsLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 1) return FUNCTIONS_PAGE_CAP;
  return Math.min(Math.floor(raw), FUNCTIONS_PAGE_MAX);
}

export function listFunctions(artifact: ArtifactService, cursor = 0, limit = FUNCTIONS_PAGE_CAP): FunctionListPage {
  const pageSize = clampFunctionsLimit(limit);
  const all = artifact.listFns();
  const start = Math.max(0, cursor);
  const page = all.slice(start, start + pageSize);
  const rows: FunctionListRow[] = page.map(({ fn }) => {
    const s: FnSummary = artifact.fn(fn);
    const size = s.lines !== null ? s.lines[1] - s.lines[0] + 1 : null;
    // `name` is the ONE name to show, most human first: the accepted
    // `fn:N` rename, then the register overlay's signal, then the bytecode
    // name (`ui/src/listing/names.ts` runs the same precedence). Before
    // this, a renamed function's row still showed the old name.
    return { fn, name: artifact.acceptedFnName(fn) ?? s.overlayName ?? s.name, size, module: s.module };
  });
  const nextCursor = start + rows.length < all.length ? start + rows.length : null;
  return { rows, total: all.length, truncated: all.length > pageSize, nextCursor };
}

/** `/api/module/{id}/source` — the whole module file plus every function
 *  it owns with its 1-based line range, so the UI can show a FILE view (all
 *  functions, click a range to focus one) instead of forcing the user down
 *  to per-function source (`/api/fn/{fn}/source`). Text is the artifact's
 *  own rendered `module_N.js` UNLESS a function in it has an accepted
 *  `reg:F:R` name (docs/UI.md "Still rough here" used to say this view was
 *  never overlay-aware) — that function's line range is then spliced with
 *  `ArtifactService.renderFn(fn)`'s re-emit, same source `/api/fn/{fn}/
 *  source` already serves, so the two views agree. `renderedFns` lists
 *  which owned functions were spliced. */
export interface ModuleSourceResult {
  readonly module: number;
  readonly file: string;
  readonly text: string;
  readonly functions: readonly { readonly fn: number; readonly name: string | null; readonly lines: readonly [number, number] }[];
  readonly renderedFns: readonly number[];
}

/** Per-module spliced result, keyed by the `ArtifactService` instance (one
 *  per project ctx, same identity `renderFn`'s own memoisation relies on) so
 *  a splice with no active names anywhere never recomputes on repeat reads,
 *  and a rename invalidates only the ONE module it lands in
 *  (`invalidateModuleSourceCache` below, called next to
 *  `ProjectService.invalidateRenderFor`'s own `artifact.invalidateRender`). */
const moduleSourceCache = new WeakMap<ArtifactService, Map<number, ModuleSourceResult>>();

/** Drops the cached `/api/module/{id}/source` splice for the module that
 *  owns `fn` (looked up live — `ArtifactService.fn` — so this stays correct
 *  even if a function moves module between builds). Called by the
 *  `set-name` route right after a write, mirroring `renderFn`'s own
 *  invalidation so the two caches never disagree about staleness. */
export function invalidateModuleSourceCache(artifact: ArtifactService, fn: number, opts: { readonly withCallers?: boolean } = {}): void {
  const cache = moduleSourceCache.get(artifact);
  if (cache === undefined) return;
  const drop = (f: number): void => {
    const mod = artifact.hasFn(f) ? artifact.fn(f).module : null;
    if (mod !== null) cache.delete(mod);
  };
  drop(fn);
  // A `fn:N` rename also changes every DIRECT CALLER's text (they reference
  // it by name), so their modules' splices are stale too. Bounded by the
  // call graph, never the whole bundle (docs/UI.md; a reference from a
  // function the call graph does not know about is docs/BUGS.md).
  if (opts.withCallers === true) for (const e of artifact.whoCalls(fn, { all: true }).rows) if (typeof e.fn === "number") drop(e.fn);
}

// `_project` is kept in the signature (every caller passes it) but no longer
// read: the accepted-name join moved into `ArtifactService.needsNameRender`,
// which knows about `fn:N` renames as well as `reg:F:R` ones.
export function moduleSource(artifact: ArtifactService, _project: ProjectService, id: number): ModuleSourceResult | null {
  let cache = moduleSourceCache.get(artifact);
  if (cache === undefined) {
    cache = new Map();
    moduleSourceCache.set(artifact, cache);
  }
  const cached = cache.get(id);
  if (cached !== undefined) return cached;

  const file = artifact.module(id).file;
  if (file === null) return null;
  const functions: { fn: number; name: string | null; lines: readonly [number, number] }[] = [];
  for (const f of artifact.ownedFns(id)) if (f.lines !== null) functions.push({ fn: f.fn, name: artifact.acceptedFnName(f.fn) ?? f.name, lines: f.lines });
  functions.sort((a, b) => a.lines[0] - b.lines[0]);

  const diskText = readFileSync(artifact.modulePath(file), "utf8");
  // `needsNameRender` is the artifact's own answer to "is the text on disk
  // stale against the accepted names?" -- named registers, a `fn:N` rename
  // of this function, or a `fn:N` rename of something it calls.
  const hasActive = functions.some((f) => artifact.needsNameRender(f.fn));
  if (!hasActive) {
    // Untouched path stays byte-identical to disk — no split/join, no
    // render call — per this module's own doc comment above.
    const result: ModuleSourceResult = { module: id, file, text: diskText, functions, renderedFns: [] };
    cache.set(id, result);
    return result;
  }

  const workingLines = diskText.split("\n");
  let delta = 0;
  const renderedFns: number[] = [];
  const outFunctions: { fn: number; name: string | null; lines: [number, number] }[] = [];
  for (const f of functions) {
    const adjLo = f.lines[0] + delta;
    const adjHi = f.lines[1] + delta;
    const rendered = artifact.needsNameRender(f.fn) ? artifact.renderFn(f.fn) : null;
    if (rendered === null) {
      outFunctions.push({ fn: f.fn, name: f.name, lines: [adjLo, adjHi] });
      continue;
    }
    // Indent every rendered line to the original range's own leading
    // whitespace (the module file's function statements may be nested,
    // e.g. inside the `__d(function(...) {` wrapper); rendered.code itself
    // has no baseline indentation, so this is a straight prepend, and
    // trailing-empty lines are trimmed rather than indented.
    const leading = /^[ \t]*/.exec(workingLines[adjLo - 1] ?? "")?.[0] ?? "";
    const renderedLines = rendered.code
      .replace(/\n+$/, "")
      .split("\n")
      .map((l) => (l.length === 0 ? l : leading + l));
    workingLines.splice(adjLo - 1, adjHi - adjLo + 1, ...renderedLines);
    const newHi = adjLo + renderedLines.length - 1;
    outFunctions.push({ fn: f.fn, name: f.name, lines: [adjLo, newHi] });
    renderedFns.push(f.fn);
    delta += renderedLines.length - (adjHi - adjLo + 1);
  }

  const result: ModuleSourceResult = { module: id, file, text: workingLines.join("\n"), functions: outFunctions, renderedFns };
  cache.set(id, result);
  return result;
}
