// try-tail matcher — docs/specs/passes/22-try-shape-try-clean.md section 8.
// Site = one `try` node whose body ends in statements that contain no block of
// the try's exception region. Those statements run only after the protected
// statements complete normally, and a throw from them is not caught by this
// region (they are outside `region.bodyBlocks`). Moving them to directly after
// the `try` is therefore exact, provided the handler cannot complete normally
// (otherwise the handler's fall-through would newly reach them).
import type { Stmt } from "../../structure/ir.ts";
import type { Match, PassContext } from "../types.ts";
import { blocksOf, canThrow, instructionsOf, usesOf } from "../tree.ts";

export type TryNode = Stmt & { readonly k: "try" };
/** `data` = how many flattened body statements stay inside the `try`. */
export type TryTailMatch = Match<Stmt, number>;

/** The body's statement list with nested `seq`s spliced in (order kept). */
export function flatten(s: Stmt): Stmt[] {
  return s.k === "seq" ? s.body.flatMap(flatten) : [s];
}

/** `false` only when control plainly cannot fall off the end of `s`. Unlike
 *  `tree.ts`'s `completesNormally`, a `try` is followed into both arms. */
export function canFallThrough(s: Stmt): boolean {
  switch (s.k) {
    case "break":
    case "continue":
    case "return":
    case "throw":
    case "unreachable":
      return false;
    case "seq":
      return s.body.every(canFallThrough);
    case "if":
      return canFallThrough(s.then) || canFallThrough(s.else);
    case "labeled":
      return canFallThrough(s.body) || usesOf(s.body, s.label).breaks > 0;
    case "try":
      return s.finalizer !== undefined || canFallThrough(s.body) || canFallThrough(s.handler);
    default:
      return true;
  }
}

export function match(node: Stmt, ctx: PassContext): TryTailMatch | null {
  if (node.k !== "try") return null;
  if (node.shape !== undefined || node.finalizer !== undefined) return null; // annotated by a later/earlier rung: leave it
  if (ctx.structured === undefined || node.cfgBlock < 0) return null; // no context / dispatch nest (spec 22 P2)
  const structured = ctx.structured;
  const region = structured.graph.cfg.regions[node.region];
  if (region === undefined || region.bodyBlocks.size === 0) return null;
  const flat = flatten(node.body);
  let cut = flat.length;
  while (cut > 0 && !blocksOf(flat[cut - 1]!).some((b) => region.bodyBlocks.has(b))) cut--;
  if (cut === 0 || cut === flat.length) return null; // nothing protected, or nothing trailing
  // Only fire where it matters: some trailing block would force the emitter's
  // `__pc` guard (outside the region's id range and able to throw).
  const ids = [...region.bodyBlocks];
  const lo = Math.min(...ids);
  const hi = Math.max(...ids);
  const forcesGuard = flat.slice(cut).some((s) => blocksOf(s).some((b) => (b < lo || b > hi) && (instructionsOf(structured, b) ?? []).some(canThrow)));
  if (!forcesGuard) return null;
  if (canFallThrough(node.handler)) return null;
  const first = blocksOf(node)[0];
  const offset = first === undefined ? 0 : (structured.graph.blocks[first]?.block?.start ?? 0);
  return { root: node, nodes: [node], data: cut, at: { functionIndex: ctx.functionIndex, offset } };
}
