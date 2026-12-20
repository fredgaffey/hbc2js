// CLI error exit: the shared `fail` and the spec 00 §6.3 exit-code mapping.

import { ErrorCode } from "../../errors.ts";
import { errorReply } from "../../machine.ts";

export function fail(code: ErrorCode, message: string, exitCode: number, json: boolean, context: Record<string, unknown> = {}): never {
  if (json) {
    // hbc2js-machine/1 envelope (spec 34); top-level code/message kept for pre-contract readers.
    process.stdout.write(JSON.stringify(errorReply(code, message, context)) + "\n");
  } else {
    // Hbc2jsError.message already carries its "CODE: " prefix; print the code once.
    const bare = message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message;
    process.stderr.write(`hbc2js: ${code}: ${bare}\n`);
  }
  process.exit(exitCode);
}

/** Exit code for a thrown `Hbc2jsError`, per spec 00 §6.3. */
export function exitCodeFor(code: ErrorCode): number {
  return code === ErrorCode.E_UNSUPPORTED_VERSION || code === ErrorCode.E_LAYOUT_AMBIGUOUS || code === ErrorCode.E_LAYOUT_NO_CANDIDATE ? 4 : 3;
}
