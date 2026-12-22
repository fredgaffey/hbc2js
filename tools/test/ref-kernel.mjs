// Reference workload for ratio perf budgets (spec-test-speed §3.6.2, "same-process reference ratio").
//
// A fixed, deterministic, single-threaded kernel shaped like the decompiler's own work: build a
// pseudo-random expression tree (small objects, arrays), rewrite it with a kind-switch visitor
// (polymorphic property access, closures), intern identifiers in a Map, print it to strings and sort
// them. Deliberately NOT sha256 (hardware SHA extensions differ per CPU) and NOT a big buffer sweep
// (page faults / memory bandwidth): calib.mjs's kernel measures those, and on hybrid laptops it read
// ŝ 1.00 while the decompiler ran 2.5x slower than the Mac. It never imports src/: a slowdown in the
// code under test must not slow the reference down with it.
//
// CLI: node tools/test/ref-kernel.mjs [reps]   (one child of a pool reference; prints the checksum)
import { argv } from "node:process";
import { fileURLToPath } from "node:url";

const KINDS = ["bin", "call", "member", "cond", "ident", "lit"];
const OPS = ["+", "-", "*", "&", "|", "<<"];

/** One deterministic pass of the kernel; returns a checksum so no engine can drop the work. */
export function refKernelOnce(nodes = 12_000) {
  let seed = 0x2f6b1d;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  let budget = nodes;
  const build = (d) => {
    budget--;
    const k = d > 9 || budget <= 0 ? KINDS[4 + rnd(2)] : KINDS[rnd(6)];
    switch (k) {
      case "bin": return { kind: k, op: OPS[rnd(6)], left: build(d + 1), right: build(d + 1) };
      case "call": { const args = []; for (let i = rnd(4); i > 0; i--) args.push(build(d + 1)); return { kind: k, callee: build(d + 1), args }; }
      case "member": return { kind: k, object: build(d + 1), prop: "p" + rnd(40) };
      case "cond": return { kind: k, test: build(d + 1), then: build(d + 1), else: build(d + 1) };
      case "ident": return { kind: k, name: "v" + rnd(300) };
      default: return { kind: "lit", value: rnd(1000) };
    }
  };
  const names = new Map();
  const fold = (n) => {
    switch (n.kind) {
      case "bin": {
        const l = fold(n.left), r = fold(n.right);
        if (l.kind === "lit" && r.kind === "lit" && n.op === "+") return { kind: "lit", value: (l.value + r.value) | 0 };
        return { kind: "bin", op: n.op, left: l, right: r };
      }
      case "call": return { kind: "call", callee: fold(n.callee), args: n.args.map(fold) };
      case "member": return { kind: "member", object: fold(n.object), prop: n.prop };
      case "cond": return { kind: "cond", test: fold(n.test), then: fold(n.then), else: fold(n.else) };
      case "ident": { let id = names.get(n.name); if (id === undefined) names.set(n.name, (id = names.size)); return { kind: "ident", name: n.name, id }; }
      default: return n;
    }
  };
  const print = (n) => {
    switch (n.kind) {
      case "bin": return `(${print(n.left)} ${n.op} ${print(n.right)})`;
      case "call": return `${print(n.callee)}(${n.args.map(print).join(", ")})`;
      case "member": return `${print(n.object)}.${n.prop}`;
      case "cond": return `${print(n.test)} ? ${print(n.then)} : ${print(n.else)}`;
      case "ident": return n.name;
      default: return String(n.value);
    }
  };
  let sum = 0;
  const lines = [];
  while (budget > 0) {
    const s = print(fold(build(0)));
    lines.push(s.length > 60 ? s.slice(0, 60) : s);
    for (let i = 0; i < s.length; i += 7) sum = (sum + s.charCodeAt(i)) | 0;
  }
  lines.sort();
  return (sum ^ lines.length ^ names.size) >>> 0;
}

/** `reps` passes of the kernel (one pool child, or one serial sample). */
export function refKernel(reps = 1) {
  let x = 0;
  for (let i = 0; i < reps; i++) x = (x + refKernelOnce()) >>> 0;
  return x;
}

if (argv[1] && fileURLToPath(import.meta.url) === argv[1]) console.log(refKernel(Number(argv[2]) || 1));
