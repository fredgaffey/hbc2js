// Coverage splicer (crawler build plan T08; spec-ui-crawler §5.4, AT-13).
//
// Inserts `__hbcCov(N);` at the start of every function body (after its directive prologue) and wraps
// expression-bodied arrows as `(__hbcCov(N), <expr>)`, by offset into the original text. Nothing is
// reprinted, so removing the returned spans gives back the original exactly. The inserted text is plain
// ES5 (a call statement and a comma expression), so the spliced source compiles with any pinned hermesc.
import { collectFunctions, parseSource, toCoverageMap, type FnSite } from "./map.ts";
import type { CoverageFn } from "../schema.ts";

export const COUNTER = "__hbcCov";

/** An inserted span, as offsets into the spliced text. */
export interface Span { start: number; end: number }

export interface SpliceResult {
  code: string;
  map: CoverageFn[];
  sites: FnSite[];
  /** in increasing order; removing them all gives back the original */
  spans: Span[];
}

export function spliceCoverage(source: string, counter: string = COUNTER): SpliceResult {
  if (!/^[A-Za-z_$][\w$]*$/.test(counter)) throw new Error(`splice: bad counter name ${counter}`);
  if (source.includes(counter)) throw new Error(`splice: the source already mentions ${counter}; refusing to splice`);
  const sites = collectFunctions(source, parseSource(source));
  // [offset, order, text]: at one offset, closing parens (order 0) precede opens/statements (order 1),
  // and opens keep outer-before-inner (id order), so the nesting stays balanced.
  const ins: [number, number, number, string][] = [];
  for (const s of sites) {
    if (s.expressionBody) {
      ins.push([s.insertAt, 1, s.id, `(${counter}(${s.id}), `], [s.closeAt!, 0, s.id, ")"]);
    } else {
      ins.push([s.insertAt, 1, s.id, `${s.needsSemicolon ? ";" : ""}${counter}(${s.id});`]);
    }
  }
  ins.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[1] === 0 ? b[2] - a[2] : a[2] - b[2]));
  const parts: string[] = [];
  const spans: Span[] = [];
  let at = 0, outLen = 0;
  for (const [off, , , text] of ins) {
    const chunk = source.slice(at, off);
    parts.push(chunk, text);
    outLen += chunk.length;
    spans.push({ start: outLen, end: outLen + text.length });
    outLen += text.length;
    at = off;
  }
  parts.push(source.slice(at));
  return { code: parts.join(""), map: toCoverageMap(sites), sites, spans };
}

/** Remove the inserted spans (the AT-13 byte check). */
export function unsplice(code: string, spans: readonly Span[]): string {
  const parts: string[] = [];
  let at = 0;
  for (const s of spans) { parts.push(code.slice(at, s.start)); at = s.end; }
  parts.push(code.slice(at));
  return parts.join("");
}
