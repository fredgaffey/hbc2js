// T07 (crawler build plan): normaliser, segment diff, verdict rollup (spec-ui-crawler §6.2; AT-24 pure part).
import { test } from "node:test";
import assert from "node:assert/strict";
import { normaliseTrace, type CrawlRecord } from "../../../src/crawl/normalise.ts";
import { diffSequence, buildEquivCrawl, type SequenceInput } from "../../../src/crawl/diff.ts";
import { validateEquivCrawl, type CrawlAction } from "../../../src/crawl/schema.ts";
import { redactString } from "../../../src/crawl/redact-text.ts";

const SHA = "a".repeat(64);
const ACTIONS: CrawlAction[] = [
  { kind: "tap", sel: { path: [["RCTText", 0]], testID: "hello" } },
  { kind: "long-press", sel: { path: [["RCTView", 0]] } },
];

interface Opts { o?: number; r?: number; tb?: number }
type Segs = CrawlRecord[][];
const op = (name: string, ...args: unknown[]): CrawlRecord => ({ k: "ui.op", op: name, args }) as CrawlRecord;
const nat = (fn: string, ...args: unknown[]): CrawlRecord => ({ k: "native", fn, args }) as CrawlRecord;
const log = (level: number, text: string): CrawlRecord => ({ k: "log", level, text });
const err = (name: string, fatal: boolean): CrawlRecord => ({ k: "err", phase: "run", name, message: "differs per side", fatal });
const send = (r: number, url = "https://api.example.test/items", hdr: Record<string, string> = {}): CrawlRecord =>
  nat("Networking.sendRequest", "GET", url, r, { accept: "application/json", ...hdr }, { string: "" }, "text", false, 0, false);

/** Paper trace: boot + two actions. `o` offsets every react tag, `r` the requestId base, `tb` the virtual clock. */
function segs({ o = 0, r = 1, tb = 0 }: Opts = {}): Segs {
  const root = 1 + o;
  return [
    [
      { k: "meta", v: 1, engine: "hermes", seed: 1 } as CrawlRecord,
      op("createView", 3 + o, "RCTView", root, { style: { flex: 1 } }),
      op("createView", 5 + o, "RCTText", root, { text: "Hello world", onPress: "<fn>" }),
      op("setChildren", 3 + o, [5 + o]),
      op("setChildren", root, [3 + o]),
      send(r),
      log(1, "boot ok for user 42"),
    ],
    [
      { k: "crawl.target", i: 0, status: "ok" },
      { k: "crawl.event", i: 0, t: tb + 100 },
      op("updateView", 5 + o, "RCTText", { text: "Tapped!" }),
      nat("Haptics.trigger", "light"),
      log(1, "tap"),
      { k: "crawl.settled", i: 0, t: tb + 150 },
    ],
    [
      { k: "crawl.target", i: 1, status: "ok" },
      { k: "crawl.event", i: 1, t: tb + 200 },
      op("createView", 7 + o, "RCTView", root, { timestamp: tb + 205 }),
      op("createView", 9 + o, "RCTText", root, { text: "Second" }),
      op("createView", 11 + o, "RCTImage", root, {}),
      op("createView", 13 + o, "RCTView", root, {}),
      op("createView", 15 + o, "RCTView", root, {}),
      op("setChildren", 7 + o, [9 + o, 11 + o, 13 + o, 15 + o]),
      op("manageChildren", root, [], [], [7 + o], [1], []),
      nat("Networking.abortRequest", r),
      { k: "crawl.settled", i: 1, t: tb + 250 },
      { k: "end" } as CrawlRecord,
    ],
  ];
}
const flat = (s: Segs): CrawlRecord[] => s.flat();
const seq = (a: CrawlRecord[] | null, b: CrawlRecord[] | null, extra: Partial<SequenceInput> = {}): SequenceInput =>
  ({ id: "s1", arch: "paper", actions: ACTIONS, a, b, ...extra });
const run = (a: CrawlRecord[] | null, b: CrawlRecord[] | null, extra: Partial<SequenceInput> = {}) => {
  const r = diffSequence(seq(a, b, extra));
  const doc = buildEquivCrawl({ crawlSha256: SHA, originalSha256: SHA, rebuiltSha256: SHA, sequences: [r] });
  assert.deepEqual(validateEquivCrawl(doc), [], "equiv-crawl/1 artifact validates");
  assert.equal(doc.verdict, r.verdict);
  return r;
};
const edit = (s: Segs, seg: number, i: number, rec: CrawlRecord): Segs => {
  const c = s.map((x) => x.slice());
  c[seg]![i] = rec;
  return c;
};

test("normalise: segments are cut at crawl.event markers; segment i+1 is action i", () => {
  const n = normaliseTrace(flat(segs()), "paper");
  assert.equal(n.segments.length, 3);
  assert.deepEqual(n.segments.map((s) => s.actionIndex), [null, 0, 1]);
  assert.equal(n.complete, true);
  assert.equal(n.bootThrow, false);
  assert.equal(n.segments[0]!.network.length, 1);
  assert.equal(n.segments[2]!.native.length, 1, "abortRequest stays a native call");
  assert.equal(n.segments[0]!.native.length, 0, "sendRequest is projected to the network stream only");
});

test("identical traces -> EQUIVALENT, no divergence, no soft", () => {
  const r = run(flat(segs()), flat(segs()));
  assert.equal(r.verdict, "EQUIVALENT");
  assert.equal(r.divergence, null);
  assert.equal(r.reason, null);
  assert.deepEqual(r.soft, []);
});

test("AT-24: react tag renumbering, requestId bases and virtual clock offsets do not diverge", () => {
  const r = run(flat(segs()), flat(segs({ o: 100, r: 57, tb: 1000 })));
  assert.equal(r.verdict, "EQUIVALENT", JSON.stringify(r.divergence));
  const a = normaliseTrace(flat(segs()), "paper");
  const b = normaliseTrace(flat(segs({ o: 100, r: 57, tb: 1000 })), "paper");
  assert.deepEqual(a.segments, b.segments);
});

test("Fabric: host node numbering differences do not diverge", () => {
  const fab = (o: number): CrawlRecord[] => [
    op("createNode", 2 + o, "RCTView", 11 + o, {}, { inst: 1 }),
    op("createNode", 4 + o, "RCTText", 11 + o, { text: "Hi there" }, { inst: 2 }),
    op("appendChild", { ref: 0 }, { ref: 1 }),
    op("createChildSet", 11 + o),
    op("appendChildToSet", { ref: 3 }, { ref: 0 }),
    op("completeRoot", 11 + o, { ref: 3 }),
    { k: "end" } as CrawlRecord,
  ];
  assert.equal(run(fab(0), fab(40), { arch: "fabric" }).verdict, "EQUIVALENT");
  const changed = fab(40);
  changed[1] = op("createNode", 44, "RCTText", 51, { text: "Hi thera" }, { inst: 2 });
  const r = run(fab(0), changed, { arch: "fabric" });
  assert.equal(r.verdict, "DIVERGENT");
  assert.equal(r.divergence!.kind, "ui-op");
});

test("a ui op differs in segment 2 -> DIVERGENT at the first hard divergence with action, selector, ±3 context", () => {
  const b = edit(segs({ o: 100 }), 2, 6, op("createView", 115, "RCTScrollView", 101, {}));
  const r = run(flat(segs()), flat(b));
  assert.equal(r.verdict, "DIVERGENT");
  const d = r.divergence!;
  assert.equal(d.segment, 2);
  assert.equal(d.actionIndex, 1);
  assert.equal(d.actionKind, "long-press");
  assert.deepEqual(d.sel, ACTIONS[1]!.kind === "back" ? null : ACTIONS[1]!.sel);
  assert.equal(d.stream, "ui");
  assert.equal(d.kind, "ui-op");
  assert.equal((d.a as { viewName: string }).viewName, "RCTView");
  assert.equal((d.b as { viewName: string }).viewName, "RCTScrollView");
  // ui stream of segment 2: 5 createView, setChildren, manageChildren, commit tree; divergence at j = 4
  assert.equal(d.context.a.length, 7, "records j-3 .. j+3");
  assert.deepEqual(d.context.a[3], d.a);
  assert.deepEqual(d.context.b[3], d.b);
  assert.equal((d.context.a[0] as { viewName: string }).viewName, "RCTText");
});

test("the first divergence wins: an earlier segment is reported before a later one", () => {
  let b = edit(segs(), 2, 6, op("createView", 15, "RCTScrollView", 1, {}));
  b = edit(b, 1, 3, nat("Haptics.trigger", "heavy"));
  const r = run(flat(segs()), flat(b));
  assert.equal(r.divergence!.segment, 1);
  assert.equal(r.divergence!.stream, "native");
  assert.equal(r.divergence!.kind, "native-call");
  assert.equal(r.divergence!.actionIndex, 0);
});

test("timestamps compare as deltas from the segment start: a 1 ms scheduling difference is real", () => {
  const b = edit(segs({ tb: 1000 }), 2, 2, op("createView", 7, "RCTView", 1, { timestamp: 1206 }));
  const r = run(flat(segs()), flat(b));
  assert.equal(r.verdict, "DIVERGENT");
  assert.equal(JSON.stringify(r.divergence!.a).includes("\"timestamp\":5"), true);
  assert.equal(JSON.stringify(r.divergence!.b).includes("\"timestamp\":6"), true);
});

test("AT-24: log text differences are soft (listed, redacted); log level is hard", () => {
  const b = edit(segs(), 0, 6, log(1, "boot ok for user 43"));
  const r = run(flat(segs()), flat(b));
  assert.equal(r.verdict, "EQUIVALENT");
  assert.deepEqual(r.soft, [
    { segment: 0, kind: "log-text", a: [redactString("boot ok for user 42")], b: [redactString("boot ok for user 43")] },
  ]);
  const lv = run(flat(segs()), flat(edit(segs(), 1, 4, log(2, "tap"))));
  assert.equal(lv.verdict, "DIVERGENT");
  assert.equal(lv.divergence!.stream, "log");
  assert.equal(lv.divergence!.kind, "log-level");
  assert.equal(lv.divergence!.segment, 1);
  const extra = segs();
  extra[1]!.splice(4, 0, log(1, "again"));
  assert.equal(run(flat(segs()), flat(extra)).divergence!.kind, "log-level", "count per segment is hard");
});

test("redacted text: equal text compares equal, different text diverges and shows only hash:length", () => {
  const b = edit(segs(), 0, 2, op("createView", 5, "RCTText", 1, { text: "Hello worle", onPress: "<fn>" }));
  const r = run(flat(segs()), flat(b));
  assert.equal(r.verdict, "DIVERGENT");
  const sa = JSON.stringify(r.divergence);
  assert.ok(!sa.includes("Hello"), "no app text in the artifact");
  assert.ok(sa.includes(redactString("Hello world")) && sa.includes(redactString("Hello worle")));
  assert.ok(sa.includes("\"RCTText\""), "structural names are kept");
});

test("network: missing, extra and differing requests", () => {
  const miss = segs();
  miss[0]!.splice(5, 1);
  assert.equal(run(flat(segs()), flat(miss)).divergence!.kind, "network-request-missing");
  const ext = segs();
  ext[0]!.splice(5, 0, send(9, "https://api.example.test/other"));
  const re = run(flat(segs()), flat(ext));
  assert.equal(re.divergence!.kind, "network-request-extra");
  assert.equal(re.divergence!.stream, "network");
  const dif = edit(segs(), 0, 5, send(1, "https://api.example.test/item"));
  assert.equal(run(flat(segs()), flat(dif)).divergence!.kind, "network-request-differs");
  const vol = edit(segs(), 0, 5, send(1, undefined, { "X-Request-Id": "abc-123" }));
  assert.equal(run(flat(segs()), flat(vol)).verdict, "EQUIVALENT", "volatile request headers are dropped");
});

test("errors: B throws where A did not -> DIVERGENT error; matching fatal on A after an action is recorded behaviour", () => {
  const b = segs();
  b[1]!.splice(3, 0, err("TypeError", false));
  const r = run(flat(segs()), flat(b));
  assert.equal(r.divergence!.stream, "error");
  assert.equal(r.divergence!.kind, "error");
  assert.deepEqual(r.divergence!.b, { name: "TypeError", fatal: false });
  const both = segs();
  both[1]!.splice(3, 0, err("TypeError", true));
  const f = run(flat(both), flat(both));
  assert.equal(f.verdict, "EQUIVALENT");
  assert.deepEqual(f.flags, ["stub-gap-suspect"]);
});

test("targets: unresolved / ambiguous on B", () => {
  const b = edit(segs(), 2, 0, { k: "crawl.target", i: 1, status: "unresolved" });
  const r = run(flat(segs()), flat(b));
  assert.equal(r.divergence!.stream, "target");
  assert.equal(r.divergence!.kind, "target-unresolved");
  assert.equal(r.divergence!.segment, 2);
  const amb = edit(segs(), 1, 0, { k: "crawl.target", i: 0, status: "ambiguous" });
  assert.equal(run(flat(segs()), flat(amb)).divergence!.kind, "target-ambiguous");
  const gone = segs().slice(0, 2);
  gone[1]!.push({ k: "end" } as CrawlRecord);
  const g = run(flat(segs()), flat(gone));
  assert.equal(g.divergence!.kind, "target-unresolved", "a segment missing on one side");
  assert.equal(g.divergence!.segment, 2);
});

test("INCONCLUSIVE: missing trace, truncated trace, boot throw on A, caller reasons", () => {
  assert.deepEqual([run(null, flat(segs())).verdict, run(null, flat(segs())).reason], ["INCONCLUSIVE", "no-vm"]);
  assert.equal(run(flat(segs()), null).reason, "no-vm");
  const cut = flat(segs()).slice(0, -3);
  const t = run(flat(segs()), cut);
  assert.deepEqual([t.verdict, t.reason, t.divergence], ["INCONCLUSIVE", "cap-hit", null]);
  const lim = [...flat(segs()).slice(0, -1), { k: "limit", why: "timeout" } as CrawlRecord];
  assert.equal(run(lim, flat(segs())).reason, "cap-hit");
  // a hard divergence in a segment both sides completed is still DIVERGENT
  const cutDiv = flat(edit(segs(), 1, 3, nat("Haptics.trigger", "heavy"))).slice(0, -3);
  assert.equal(run(flat(segs()), cutDiv).verdict, "DIVERGENT");
  const boot = [{ k: "err", phase: "boot", name: "Error", message: "no module" } as CrawlRecord];
  assert.equal(run(boot, flat(segs())).reason, "boot-throw");
  const forced = run(flat(segs()), flat(segs()), { reason: "nondeterministic-prefix" });
  assert.deepEqual([forced.verdict, forced.reason], ["INCONCLUSIVE", "nondeterministic-prefix"]);
});

test("rollup: DIVERGENT > INCONCLUSIVE > EQUIVALENT; artifact validates", () => {
  const eq = diffSequence(seq(flat(segs()), flat(segs())));
  const inc = diffSequence({ ...seq(null, flat(segs())), id: "s2" });
  const div = diffSequence({ ...seq(flat(segs()), flat(edit(segs(), 1, 3, nat("Haptics.trigger", "x")))), id: "s3" });
  const mk = (s: ReturnType<typeof diffSequence>[]) =>
    buildEquivCrawl({ crawlSha256: SHA, originalSha256: SHA, rebuiltSha256: SHA, sequences: s });
  assert.equal(mk([eq, inc, div]).verdict, "DIVERGENT");
  assert.equal(mk([eq, inc]).verdict, "INCONCLUSIVE");
  assert.equal(mk([eq]).verdict, "EQUIVALENT");
  assert.equal(mk([]).verdict, "EQUIVALENT");
  for (const d of [mk([eq, inc, div]), mk([])]) assert.deepEqual(validateEquivCrawl(d), []);
});

// Mutation-check additions (each fails with the named mutation of normalise.ts / diff.ts applied).
test("host-node values inside native call args are renumbered (mutation: raw __hbcNode passes through)", () => {
  const mk = (o: number): CrawlRecord[] => [nat("Mod.measure", { __hbcNode: 7 + o }, 1), { k: "end" } as CrawlRecord];
  assert.equal(run(mk(0), mk(500)).verdict, "EQUIVALENT");
});

test("request headers: names are case-insensitive, method case and URL spelling are normalised", () => {
  const a = edit(segs(), 0, 5, nat("Networking.sendRequest", "GET", "https://api.example.test", 1, { Accept: "x" }, null, "text"));
  const b = edit(segs(), 0, 5, nat("Networking.sendRequest", "get", "https://API.example.test/", 1, { accept: "x" }, null, "text"));
  assert.equal(run(flat(a), flat(b)).verdict, "EQUIVALENT", "method case, host case + trailing slash, header-name case");
});

test("requestId renumbering is by first appearance: aborting a different request diverges (mutation: sendRequest id not renumbered)", () => {
  const mk = (abort: number): CrawlRecord[] =>
    [send(5), send(6, "https://api.example.test/b"), nat("Networking.abortRequest", abort), { k: "end" } as CrawlRecord];
  assert.equal(run(mk(6), mk(6)).verdict, "EQUIVALENT");
  const r = run(mk(6), mk(5));
  assert.equal(r.verdict, "DIVERGENT");
  assert.equal(r.divergence!.kind, "native-call");
});

test("network: a request appended after the last matching one is 'extra', not 'missing'", () => {
  const ext = segs();
  ext[0]!.splice(6, 0, send(9, "https://api.example.test/more"));
  assert.equal(run(flat(segs()), flat(ext)).divergence!.kind, "network-request-extra");
});

test("a fatal error in segment 0 (boot-run) does not raise stub-gap-suspect; only fatal after an action does", () => {
  const t = segs();
  t[0]!.splice(6, 0, err("Boom", true));
  const r = run(flat(t), flat(t));
  assert.deepEqual(r.flags, []);
});

test("an `end` record together with a `limit` record is a truncated trace -> INCONCLUSIVE cap-hit", () => {
  const t = flat(segs());
  const r = run(t, [...t, { k: "limit", why: "events" } as CrawlRecord]);
  assert.equal(r.verdict, "INCONCLUSIVE");
  assert.equal(r.reason, "cap-hit");
});
