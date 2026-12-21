// Crawler plan T20 (spec-ui-crawler §5.4): function coverage in the VM.
// hostPrelude (boot-host/index.ts) appends this fragment after events.ts,
// only when `plan.crawl` is set. It embeds shared/rle.js. With
// `plan.crawl.coverage = {functions: n}` (read from the one `__hbcHost`
// JSON, AT-27) it defines the counter the coverage splicer
// (src/crawl/coverage/splice.ts) inserts, a non-enumerable global
// `__hbcCov(N)` that sets bit N of an n-bit bitmap, and wraps the run's
// `finish` (a prelude function of the same scope) so the end of every
// episode first emits one `crawl.cov {covered}` record, the bitmap as
// shared/rle.js's canonical run-length string. Without it the fragment
// changes nothing. Plain ES5, no interpolation.
import { sharedSource } from "../../../crawl/shared/load.ts";

const FRAGMENT = `
  // Crawler T20: coverage counter + dump (boot-host/prelude/coverage.ts).
  if (__hbcHost.crawl.coverage !== undefined) (function () {
    var bits = [];
    for (var n = __hbcHost.crawl.coverage.functions, j = 0; j < n; j++) bits.push(0);
    Object.defineProperty(globalThis, "__hbcCov", { value: function (id) { bits[id] = 1; }, writable: false, enumerable: false, configurable: false });
    var end = finish;
    finish = function (why) {
      emit({ k: "crawl.cov", covered: __hbcCrawlRle.encode(bits) });
      end(why);
    };
  })();
`;

/** The fragment text (embeds the shared RLE codec). */
export function coveragePrelude(): string {
  return "\n" + sharedSource("rle") + "\n" + FRAGMENT;
}
