// ---------------------------------------------------------------------------
// Naming overlay (Design D) — `hbc2js name …` and `hbc2js render`.
// docs/RENAME.md.
// ---------------------------------------------------------------------------

/** Grab `--flag value`; returns undefined when absent. */
export function flagValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}
