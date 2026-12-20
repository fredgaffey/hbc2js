// The stray sentinel's per-run classifier (liveness-stray.test.ts), shared
// with its own unit test. review-livefix F5: a strict-mode
// `LivenessUnknownList` thrown inside a pass's `rewrite`/`check` reaches the
// caller wrapped as E_PASS_CRASH (ast.ts applyAstPasses), and the decompiler
// may swallow it entirely; the classifier therefore reads the module's own
// strict-throw counter, not the type of whatever escaped.
import { LivenessUnknownList, livenessFramedQueries, livenessStrayQueries, livenessStrictThrows, resetLivenessStrayQueries } from "../../src/passes/liveness.ts";

/** Runs `fn` (strict mode set by the caller) and returns the sentinel rows
 *  for it (empty: clean) plus the framed-query count. */
export function strictRun(name: string, fn: () => void): { rows: string[]; framed: number } {
  resetLivenessStrayQueries();
  const rows: string[] = [];
  let escaped = false;
  try {
    fn();
  } catch (e) {
    escaped = e instanceof LivenessUnknownList;
    // any other failure is not the sentinel's business
  }
  const thrown = livenessStrictThrows();
  if (thrown > 0 || escaped) rows.push(`${name}: threw ${thrown}x (match, rewrite or check)`);
  else if (livenessStrayQueries() !== 0) rows.push(`${name}: ${livenessStrayQueries()} stray`);
  return { rows, framed: livenessFramedQueries() };
}
