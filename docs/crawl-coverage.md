# Crawl function coverage (splicer and bitmap)

The crawler steers by function coverage (spec-ui-crawler §5.4). `src/crawl/coverage/splice.ts` parses the
original boot source with `@babel/parser` and, by offset and without reprinting, inserts `__hbcCov(N);` at
the start of every function body (after its directive prologue, with a leading `;` when the last directive
has no semicolon, so `"use strict"` stays a directive) and wraps an expression-bodied arrow as
`(__hbcCov(N), <expr>)`. Every function kind gets one id, 0..n-1 in source order: declarations,
expressions, arrows, object and class methods, getters, setters, constructors (the counter runs before
`super()`, which is legal because it does not touch `this`), private methods, async and generator variants
(a generator's counter fires on the first `next()`, when its body first runs). `src/crawl/coverage/map.ts`
builds the coverage/1 map `N -> {start, end, name, metroModuleId}` in the same pass: offsets are UTF-16
code units of the original, `name` is the own name, the method key, or the binding the function is
assigned to (null for computed keys and bare callbacks), and `metroModuleId` is the numeric second
argument of the nearest enclosing `__d(...)` call. Removing the returned spans gives the original text
exactly (AT-13), and every construct fixture prints the same spliced and unspliced in `node:vm`. The splicer
refuses a source that already contains the counter name. The `covered` field of coverage/1 is the
canonical run-length string from `src/crawl/shared/rle.js` (ES5, shared with the VM prelude): decimal run
lengths joined by `,`, alternating 0-runs and 1-runs starting with a 0-run, only the first run may be 0,
the empty bitmap is `""`, so `[1,0]` is `"0,1,1"`. The schema validator requires it to encode exactly
`functionCount` bits.
