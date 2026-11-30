// Env-gated per-pass CPU-time accounting (docs/PERF-TESTS.md "Per-pass
// timing"). HBC2JS_PASS_TIMING=1 accumulates the ms each pass spends in the
// stage-A (driver.ts) and AST (ast.ts) drivers — match + rewrite + check, plus
// the round-trip / whole-function parse charged to the pass that triggered it —
// and prints a table to stderr when the process exits. Off: zero work beyond
// one boolean test per pass per function. Module-level analyses a pass
// pulls in lazily (src/analysis/this-free.ts, babel-async.ts via tree.ts)
// also report as `analysis:<name>` -- nested, so ALSO inside the asking
// pass's own row.
const enabled = process.env["HBC2JS_PASS_TIMING"] === "1";
const totals = new Map<string, { ms: number; calls: number }>();

export function passTimingEnabled(): boolean {
  return enabled;
}

function threadCpuMs(): number {
  const u = process.threadCpuUsage();
  return (u.user + u.system) / 1000;
}

export function passTimingNow(): number {
  return enabled ? threadCpuMs() : 0;
}

export function recordPassTime(name: string, start: number): void {
  if (!enabled) return;
  const ms = threadCpuMs() - start;
  let t = totals.get(name);
  if (t === undefined) totals.set(name, (t = { ms: 0, calls: 0 }));
  t.ms += ms;
  t.calls++;
}

if (enabled) {
  process.on("exit", () => {
    const rows = [...totals].sort((a, b) => b[1].ms - a[1].ms);
    const sum = rows.reduce((s, [, t]) => s + t.ms, 0);
    const lines = [`[pass-timing pid ${process.pid}] passes ${sum.toFixed(0)} ms of ${threadCpuMs().toFixed(0)} ms thread CPU`];
    for (const [name, t] of rows) lines.push(`  ${t.ms.toFixed(0).padStart(8)} ms  ${String(t.calls).padStart(7)} fns  ${name}`);
    process.stderr.write(lines.join("\n") + "\n");
  });
}
