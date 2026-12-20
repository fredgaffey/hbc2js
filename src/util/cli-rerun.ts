// The exact command line that re-runs this CLI invocation with changes (an
// extra node flag such as --max-old-space-size, an extra CLI flag such as
// --lenient-env). Built from process.execPath and the real script path, never
// a PATH lookup like `$(command -v hbc2js)`, which is wrong when the CLI was
// started as `node dist/cli.js` or `node src/cli.ts` (haiku-exp round 1, F1/F2).
import { realpathSync } from "node:fs";

/** POSIX-shell quoting: bare when safe, otherwise single-quoted. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface RerunParts {
  readonly execPath: string;
  readonly execArgv: readonly string[];
  /** The CLI script (process.argv[1]). */
  readonly script: string;
  /** The CLI arguments (process.argv.slice(2)). */
  readonly args: readonly string[];
}

export function currentInvocation(): RerunParts {
  let script = process.argv[1] ?? "hbc2js";
  try {
    script = realpathSync(script);
  } catch {
    /* keep the path as given */
  }
  return { execPath: process.execPath, execArgv: process.execArgv, script, args: process.argv.slice(2) };
}

/** The re-run command: `nodeFlags` replace any same-named node flag already
 *  given, `addArgs` are appended to the CLI arguments unless already present. */
export function rerunCommand(parts: RerunParts, opts: { readonly nodeFlags?: readonly string[]; readonly addArgs?: readonly string[] } = {}): string {
  const flagName = (f: string): string => f.split("=")[0]!;
  const replaced = new Set((opts.nodeFlags ?? []).map(flagName));
  const execArgv = [...parts.execArgv.filter((f) => !replaced.has(flagName(f))), ...(opts.nodeFlags ?? [])];
  const args = [...parts.args, ...(opts.addArgs ?? []).filter((a) => !parts.args.includes(a))];
  return [parts.execPath, ...execArgv, parts.script, ...args].map(shellQuote).join(" ");
}

/** The E_ENV_UNRESOLVED text for the CLI: what it means and the exact working
 *  re-run line with --lenient-env (haiku-exp round 1, F1). Strict stays the
 *  default (spec 03 §6.4, the R3 rule). */
export function envUnresolvedHint(message: string, rerun: string): string {
  return (
    `${message}\n` +
    `        Real app bundles often have a few of these. To decompile anyway, with a loud __hbc_unresolved_env(...) marker\n` +
    `        (which throws if reached) at each unresolved site, re-run with --lenient-env:\n` +
    `          ${rerun}`
  );
}
