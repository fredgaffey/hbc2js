# Crawl equivalence: trace normalisation and segment diff

`src/crawl/normalise.ts` turns one side's crawl trace (records `crawl.event` / `crawl.target` / `ui.op` /
`native` / `err` / `log` / `limit` / `end`) into segments: segment 0 is boot + run and `crawl.event i`
starts segment i + 1, the effect of action i. Each segment is projected per stream with symmetric rules
(react tags renumbered by first appearance through the shared tree model, plus a canonical tree hash per
root commit; `requestId` / `socketId` renumbered by order; `timestamp` / `timeStamp` / `*At` numbers as
deltas from the segment start; `Networking.sendRequest` as method, WHATWG-normalised URL, headers minus a
small volatile set, body SHA-256 and responseType; errors as name + fatal; logs as levels, with message
text kept only for the soft comparison). `src/crawl/diff.ts` walks segments in order and, within a
segment, the streams target, error, ui, native, network, log; the first hard mismatch is the `equiv-crawl/1`
divergence, with the action, selector and a ±3 record context, every string longer than 3 characters
redacted except structural names (op, viewName, fn, error name). Log text differences are listed as soft.
Precedence per sequence: caller reason > missing trace (`no-vm`) > A threw at boot (`boot-throw`) > a hard
divergence in a segment both sides completed > a truncated trace (`cap-hit`) > EQUIVALENT; the document
verdict is the rollup.
