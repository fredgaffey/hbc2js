// node --test reporter (spec-test-speed §3.6.1): one JSON line per test:pass / test:fail /
// test:skip at every nesting level, then one {"end":true,counts} line. The runner's verdict is built from this, never from the spec
// reporter's text. Fields: {file, path, nesting, status, durationMs, failureType, errorCode,
// causeCode, codes, message}. `codes` is every `code` on the error's cause chain (outermost first).
const MAX_MSG = 500;
export function codeChain(err) {
  const out = [];
  const seen = new Set();
  for (let e = err; e && typeof e === "object" && !seen.has(e) && out.length < 16; e = e.cause) {
    seen.add(e);
    if (typeof e.code === "string") out.push(e.code);
  }
  return out;
}
export default async function* outcomeReporter(source) {
  const counts = { rows: 0, fail: 0, todoFail: 0, pass: 0, skip: 0 };
  const stacks = new Map(); // file -> names by nesting (test:start comes in definition order)
  for await (const ev of source) {
    const d = ev.data;
    const key = d?.file ?? "";
    if (ev.type === "test:start") {
      const s = stacks.get(key) ?? [];
      s.length = d.nesting;
      s[d.nesting] = d.name;
      stacks.set(key, s);
      continue;
    }
    if (ev.type !== "test:pass" && ev.type !== "test:fail") continue;
    const s = stacks.get(key) ?? [];
    const path = [...s.slice(0, d.nesting), d.name];
    const err = d.details?.error;
    // node exits 0 for a failing {todo} test: it is "todo-fail", never a failure.
    const status = ev.type === "test:fail" ? (d.todo !== undefined && d.todo !== false ? "todo-fail" : "fail")
      : (d.skip !== undefined || d.todo !== undefined) ? "skip" : "pass";
    counts.rows++;
    counts[status === "todo-fail" ? "todoFail" : status]++;
    const inner = err?.cause ?? err;
    yield JSON.stringify({
      file: d.file ?? null, path, nesting: d.nesting, status,
      durationMs: d.details?.duration_ms ?? null,
      failureType: err?.failureType ?? null,
      errorCode: inner?.code ?? null,
      causeCode: inner?.cause?.code ?? null,
      codes: err ? codeChain(err.cause) : [],
      message: err ? String(inner?.message ?? err.message ?? "").slice(0, MAX_MSG) : null,
    }) + "\n";
  }
  // Final line: the runner requires it (and matching counts) whenever a stage exits non-zero.
  yield JSON.stringify({ end: true, counts }) + "\n";
}
