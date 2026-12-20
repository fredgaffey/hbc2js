// src/deps/types.ts — the report-level dependency tier a `DepsReport` entry
// is filed under (D17a, extended with `hint`). Distinct from `ConfidenceTier`
// (`src/deps/match.ts`), which scores a single signature-DB match; this is
// the tier a *reported dependency* ends up in once match/guess/confirm and
// the precision rules (`src/deps/report.ts`) have
// all weighed in.
//
//   confirmed — db-match "high" tier, or `--confirm` fingerprinted a real
//               npm build against the target. Written into `package.json`;
//               counts toward `attribution.percentAttributed`.
//   guessed   — >=2 independent evidence kinds (`src/deps/guess.ts`),
//               aggregate confidence >= `GUESS_CONFIDENCE_FLOOR`. Counts
//               toward attribution; never written into `package.json`.
//   hint      — exactly one evidence kind, and only when that kind is
//               high-specificity: a curated `NativeModules`/
//               `TurboModuleRegistry` name, a package-name string literal
//               that itself carries a version, or a curated API-host
//               constant (`isHintEligibleEvidence`, `src/deps/guess.ts`).
//               Never a bare npm-search hit, an APK hint, or a
//               dependency-edge alone — none of those are specific enough
//               to stand without corroboration. Reported for visibility
//               only: never in `package.json`, never counted in
//               `attribution.percentAttributed`.
export type DepTier = "confirmed" | "guessed" | "hint";
