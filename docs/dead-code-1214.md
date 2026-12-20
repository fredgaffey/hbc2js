# Dead-code sweep, 2026-12-14 (branch `hub-deadcode-1214`)

The goal was a smaller codebase with no change in behaviour: delete only code that
is provably never used.

## Method

1. **Export and reachability scan.** A throwaway ts-prune-style script used the
   TypeScript compiler API already in `node_modules`, so no dependency was added.
   It parsed every `.ts/.tsx/.mts/.mjs/.js` file under `src/`, `tests/`, `tools/`,
   `ui/src/`, `ui/e2e/` and `skills/`, plus `ui/vite.config.ts` and
   `ui/vitest.config.ts`. It recorded:
   - every static `import`/`export … from`, `import()` with a literal argument,
     and `import("…").X` type reference. Paths were resolved relatively and
     through the UI's `@ui-core/*` Vite alias.
   - every top-level `export` in `src/`.
   - every identifier occurrence in each file, so an export that its own file
     still uses is not counted as dead.

   An export counts as dead only when **no file imports it by name**, **no file
   imports its module as a namespace or by `export *` or dynamic import**,
   **`src/index.ts` (the package API) does not re-export it**, and **no
   identifier in its own file refers to it**. Tests and tools count as uses.

   For reachability, the roots were `src/cli.ts`, `src/index.ts`, every file
   outside `src/`, and every `src/` file whose base name appears as a string
   literal. That last rule covers `siblingWorkerPath("deps-worker", …)` and the
   other worker entry points. No `src/` file was unreachable.
2. **Cascade.** Deleting an export can leave its private helpers and imports
   unused. `noUnusedLocals` in `tsconfig.json` makes `npm run typecheck` report
   those. Each one was then removed or kept by hand, as listed below.
3. **Constant flags and commented-out code.** A grep for top-level
   `const X = true|false` and `if (true|false|0)` found nothing. The commented
   code that does exist (`// constructor(a1) { … }` and similar) consists of
   worked examples in doc comments, not disabled code, so it was kept.
4. **Proof of no behaviour change.**
   - `npm run build` and `npm run typecheck` pass.
   - **Byte-identical decompile output.** Before any edit, `dist/` was built
     from `origin/main` (27a7cb0f). A scratch script then called
     `dist/decompile.js` `decompile()` on all 1885 construct fixtures
     (`tests/fixtures/constructs/*/*.hbc`: plain, `.min` and `.obf` at every
     version). It hashed `code`, `helpersUsed`, `diagnostics`,
     `forcedOpcodeTable` and `decompileDiagnostics`. After the deletions, the
     same run on the new `dist/` gave a hash list identical to the baseline
     (checked with `cmp`).
   - The full gate was run once at the end.

## Removed (src lines deleted, net)

| Area | Lines | Symbols |
|---|---|---|
| passes | 87 | `stmtIndexPositions`, `isomorphicModuloRegisters`, `renameIdent` (fn-naming), `isRegisterId`, `extractFunc` (spread-rest), `passTimingEnabled`, `lastInstruction` (tree.ts), unused `RefuseReason` type aliases in default-params, destructure, literal-forms and optional-chain |
| util | 35 | `readU32At`, `readU8At`, `offset`, `colorEnabled`, `disableProgress` |
| native | 30 | `openExtractedDir` (and its now-unused fs/path imports), `findZipEntry` |
| cfg | 18 | `checkEraConsistency`, `blocksInRpo` |
| readability | 16 | `copyTree`, `skillForKind`, `DEFAULT_HAIKU_MODEL` |
| emit | 11 | `_unusedHelpers` (and the `prop` import), `condRegisters` |
| tables | 10 | `operandRoles` (the table-level `operandRolesForTable` is what's used) |
| name-overlay | 10 | `nativeStringKey`, `isNativeKey` |
| deps | 10 | `tierRank` and its private `TIER_RANK` |
| project | 10 | `ProjectRecord`, `RECORD_FILE_KINDS`, `rowSortKey` |
| mcp | 9 | `agentHelpDir`, `McpServerOpts` (and its type import) |
| parse | 8 | `optionsOffset`, `assertNever` (and its error imports) |
| harness | 8 | `readGoldenTrace` |
| projdb | 8 | `dbRevertTag`, `dbRevertFinding` |
| artifact | 7 | `hashSemanticFiles` |
| ui-core | 2 | `PresetName` |
| device | 1 | `Subcommand` type |
| **total** | **about 280** | |

## Candidates left in place

- `src/emit/semantics.ts` (`semanticsFor`, `HERMES_84_TO_99`,
  `VersionSemantics`): nothing calls it. The file header says the per-version
  table is kept deliberately as a mechanism, so that a Hermes fix becomes a
  one-line change. Deleting it would remove that documentation.
- `quarantine` in `src/deps/sigdb-sql.ts`: unused, but spec 15
  (`docs/specs/15-sigdb-schema.md`) names it as part of the sigdb API.
- `hasWorkEvalOverlap` in `src/fuzzgen/seedRange.ts`: unused, but
  `docs/fuzz/CONSTRUCT-FUZZER.md` describes it as the scoreboard's check.
- `DepTier` in `src/deps/types.ts`: the type itself is unreferenced, but the
  long comment above it is the only definition of the three dependency tiers.
- Unused resource-type constants in `src/native/restable.ts`
  (`RES_NULL_TYPE`, `RES_XML_*_NAMESPACE_TYPE`, `RES_XML_CDATA_TYPE`,
  `RES_XML_RESOURCE_MAP_TYPE`, `RES_TABLE_TYPE_SPEC_TYPE`, `TYPE_FLOAT`): they
  are one-liners that complete the Android format table.
- `src/` files that only tests or tools import: `src/deps/baseline-owners.ts`
  (also used by `tools/pkgsig/bulk/build-baselines.mjs`),
  `src/readability/rater.ts` (the spec 28 accuracy rater) and
  `src/ui-core/keymap-config.ts`. These are live measurement and test support
  code.
- About 720 exports are used only inside their own file. Dropping the `export`
  keyword would shrink the API surface but delete no lines, so they were left
  alone.
