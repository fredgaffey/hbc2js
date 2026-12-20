// Heap and progress helpers shared by the whole-bundle commands (decompile, init); moved from src/cli.ts (haiku-fixes-1214 F2/F4).
import v8 from "node:v8";
import { DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, scopedHeapBytes } from "../../util/heap-reexec.ts";
import { currentInvocation, rerunCommand } from "../../util/cli-rerun.ts";

export function warnIfHeapTooSmall(inputBytes: number, name: string, scoped = false): void {
  const needBytes = scoped ? scopedHeapBytes(inputBytes) : inputBytes * DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE;
  const limitBytes = v8.getHeapStatistics().heap_size_limit;
  if (needBytes <= limitBytes) return;
  const gb = (n: number): string => (n / 1024 ** 3).toFixed(1);
  process.stderr.write(
    `hbc2js: ${name} is ${(inputBytes / 1024 ** 2).toFixed(1)} MB; decompiling it needs roughly ${gb(needBytes)} GB of heap ` +
      `and this Node's limit is ${gb(limitBytes)} GB.\n` +
      `        Re-run as: ${rerunCommand(currentInvocation(), { nodeFlags: [`--max-old-space-size=${Math.ceil(needBytes / 1024 ** 2)}`] })}\n`,
  );
}

/** Progress lines for a whole-bundle run: on when stderr is a TTY or the
 *  command was given --progress, never under --json. */
export function wantProgress(flag: boolean, json: boolean): boolean {
  return !json && (flag || process.stderr.isTTY === true);
}
