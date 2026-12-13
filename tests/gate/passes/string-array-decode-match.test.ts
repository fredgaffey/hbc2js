// spec 36 §4: the string-array matcher (src/passes/string-array-decode/match.ts)
// on the stage-B shape of the `.obf` construct variants. Recognition runs on a
// fresh in-process decompile of three small fixtures at v94 (prelude inlined
// into the global function as a `__state0` state machine) and v99 (prelude is
// its own `while(true) try` function), then feeds the extracted family to the
// pure decoder core: every decoded site must be a literal of the fixture's
// un-obfuscated source. Refusals run on a hand-built v99-shaped excerpt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { cachedDecompile } from "../../support/decompiled.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";
import { matchStringArray } from "../../../src/passes/string-array-decode/match.ts";
import { resolveStringArray } from "../../../src/passes/string-array-decode/decoders.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
// 05: hoisting `undefined` store to the accessor's env slot; 14: accessor
// copy inside a throwing branch (branch-aware register state).
const FIXTURES = ["01-if-else-chain", "05-for-in-object", "14-nested-try-catch", "22-nested-closures-counters"];

/** The array literal inside the obfuscator's array function, from source.obf.js. */
function sourceArray(dir: string): string[] {
  const src = readFileSync(join(CONSTRUCTS, dir, "source.obf.js"), "utf8");
  const m = /const _0x[0-9a-f]+ = \[([\s\S]*?)\];/.exec(src);
  assert.ok(m, `${dir}: array literal`);
  return [...m[1]!.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1]!.replace(/\\(.)/g, "$1"));
}

for (const dir of FIXTURES) {
  test(`spec 36 §4: ${dir}.obf matched at v94 and v99, same rotation, every site decodes to a source literal`, async () => {
    const plain = readFileSync(join(CONSTRUCTS, dir, "source.js"), "utf8");
    const rotations: number[] = [];
    for (const v of [94, 99]) {
      const file = join(CONSTRUCTS, dir, `v${v}.obf.hbc`);
      assert.ok(existsSync(file), `${file} missing`);
      const stmts = await jsToStmts(cachedDecompile(new Uint8Array(readFileSync(file))).code, { undefinedAsLit: false });
      const m = matchStringArray(stmts);
      assert.ok(m.ok, `${dir} v${v}: refused (${m.ok ? "" : m.reason})`);
      assert.equal(m.family.encoding, "rc4");
      assert.deepEqual(m.family.array, sourceArray(dir));
      assert.ok(m.family.rotation !== undefined && "check" in m.family.rotation, "check-form rotation");
      assert.ok(m.sites.length > 0, "at least one call site");
      const r = resolveStringArray(m.family, m.sites);
      assert.ok(r.ok, `${dir} v${v}: ${r.ok ? "" : r.reason}`);
      rotations.push(r.rotation);
      let fromSource = 0;
      r.results.forEach((s, i) => {
        assert.ok(s.ok, `${dir} v${v} site ${i}: ${s.ok ? "" : s.reason}`);
        // Either text of the plain source, or one of the obfuscator's own
        // five-letter proxy-object keys (controlFlowFlattening /
        // stringArrayCallsTransform), which exist only in decoded form.
        if (plain.includes(s.value)) fromSource++;
        else assert.match(s.value, /^[A-Za-z]{5}$/, `${dir} v${v}: decoded ${JSON.stringify(s.value)} is neither source text nor a proxy key`);
      });
      assert.ok(fromSource > 0, `${dir} v${v}: no decoded site is source text`);
    }
    assert.equal(rotations[0], rotations[1], "rotation is a property of the source, not of hermesc");
  });
}

// Hand-built excerpt in the v99 stage-B shape (names and structure as printed
// for 22-nested-closures-counters; array shortened, decoder body reduced to
// the markers the matcher requires).
const EXCERPT = `
(function () {
  function _fn0() {
    let _e0_0;
    function _fn1() {
      let _e1_0;
      function _0xarr() {
        return _e1_0;
      }
      _e1_0 = ["aaa", "bbb", "ccc"];
      let r1 = globalThis;
      r1._0xarr = _0xarr;
      let x = (0, r1._0xarr)();
      return x;
    }
    function _fn4(a1, a2) {
      let r0, r5, _0xarr, list, r8, r4_3, r3_6, hAzsiv;
      let _e4_0;
      function _0xdec(a1, a2) {
        let s = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=";
        let d = decodeURIComponent(a1);
        let limit = 256;
        return d + s + limit;
      }
      r0 = a1 - 100;
      r5 = globalThis;
      _0xarr = r5._0xarr;
      list = _0xarr();
      r8 = list[r0];
      if (r5._0xacc.init === undefined) {
        r5._0xacc.dec = _0xdec;
        r5._0xacc.cache = {};
      }
      r4_3 = list[0];
      if (r5._0xacc.head !== r4_3) {
        r5._0xacc.cache = {};
        r5._0xacc.head = r4_3;
      }
      r3_6 = r5._0xacc.cache[r0];
      if (r3_6 === undefined) {
        hAzsiv = r5._0xacc.dec(r8, a2);
        r5._0xacc.cache[r0] = hAzsiv;
        r3_6 = hAzsiv;
      }
      return r3_6;
    }
    function _fn5(a1, a2) {
      let r37 = a2;
      let acc = globalThis._0xacc;
      let r34 = undefined;
      let arr = a1();
      let r1 = 101;
      let r2 = "k1";
      while (true) {
        try {
          while (true) {
            r40 = parseInt(acc(r1, r2)) / 1;
            r41 = parseInt;
            r42 = -r41(acc(102, "k2"));
            r43 = r42 * (parseInt(acc(100, "k3")) / 3);
            r40 = r40 + r43;
            if (r40 === r37) {
              return r34;
            }
            r39 = arr.push;
            r38 = arr.shift();
            r38 = Reflect.apply(r39, arr, [r38]);
            continue;
          }
        } catch {
          r38 = arr.push(arr.shift());
          continue;
        }
      }
    }
    let r5 = globalThis;
    r5._0xarr = _fn1;
    r5._0xacc = _fn4;
    let acc2 = r5._0xacc;
    _e0_0 = acc2;
    _fn5(r5._0xarr, 12345);
    let r9 = 102;
    print(acc2(r9, "zz"), "plain");
    return undefined;
  }
  return _fn0.call(globalThis);
})();
`;

test("spec 36 §4: hand-built v99-shape excerpt yields the exact family and sites", async () => {
  const m = matchStringArray(await jsToStmts(EXCERPT, { undefinedAsLit: false }));
  assert.ok(m.ok, m.ok ? "" : m.reason);
  assert.deepEqual(m.family, {
    array: ["aaa", "bbb", "ccc"],
    offset: 100,
    encoding: "rc4",
    rotation: {
      target: 12345,
      check: {
        kind: "bin",
        op: "+",
        l: { kind: "bin", op: "/", l: { kind: "parseInt", index: 101, key: "k1" }, r: { kind: "num", value: 1 } },
        r: {
          kind: "bin",
          op: "*",
          l: { kind: "neg", e: { kind: "parseInt", index: 102, key: "k2" } },
          r: { kind: "bin", op: "/", l: { kind: "parseInt", index: 100, key: "k3" }, r: { kind: "num", value: 3 } },
        },
      },
    },
  });
  assert.deepEqual(
    m.sites.map((s) => [s.index, s.key]),
    [[102, "zz"]],
    "check terms are not sites",
  );
  assert.equal(m.unresolved.length, 0);
});

const REFUSALS: [string, (s: string) => string, string][] = [
  ["shadowed parseInt", (s) => s.replace("let r37 = a2;", "let r37 = a2;\n      let parseInt = Math.floor;"), "builtin-shadowed"],
  ["accessor stored into an object", (s) => s.replace(`print(acc2(r9, "zz"), "plain");`, `print({f: acc2});`), "escape"],
  ["accessor passed as an argument", (s) => s.replace(`print(acc2(r9, "zz"), "plain");`, `print(acc2);`), "escape"],
  ["array function returned", (s) => s.replace("return undefined;\n  }\n  return _fn0", "return r5._0xarr;\n  }\n  return _fn0"), "escape"],
  ["non-literal array entry", (s) => s.replace(`["aaa", "bbb", "ccc"]`, `["aaa", "bbb", String(1)]`), "no-array-fn"],
  ["no base64 alphabet in accessor", (s) => s.replace("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=", "abc"), "no-accessor"],
  ["check uses Math.floor, not parseInt", (s) => s.replaceAll("parseInt", "Math.floor"), "rotation-shape"],
  ["rotation without a try", (s) => s.replace("} catch {\n          r38 = arr.push(arr.shift());\n          continue;\n        }", "} finally {}"), "rotation-shape"],
  ["second array mutation elsewhere", (s) => s.replace("let r9 = 102;", "let r9 = 102;\n    (0, r5._0xarr)().push(\"x\");"), "escape"],
  ["two accessors", (s) => s.replace("function _fn5(", "function _fn6(a1, a2) { let q = a1 - 3; let o = {}; let z = q[0]; function d(a1, a2) { return \"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=\" + decodeURIComponent(a1) + 256; } return (0, globalThis._0xarr)(); }\n    function _fn5("), "ambiguous"],
];

for (const [name, mutate, reason] of REFUSALS) {
  test(`spec 36 §4/§7: look-alike refused: ${name}`, async () => {
    const src = mutate(EXCERPT);
    assert.notEqual(src, EXCERPT, "mutation applied");
    const m = matchStringArray(await jsToStmts(src, { undefinedAsLit: false }));
    assert.equal(m.ok ? "ok" : m.reason, reason);
  });
}
