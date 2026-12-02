"use strict";
// app-fuzz seed 1102 (fuzz-1130), HBC 98/99: the inner do-while's test reads a
// register its own body redefines on every iteration, and the outer loop body
// assigns the same register just before the inner loop. expr-rebuild folded
// that outer def into the do-while's test -- `} while (_e1_5 < 3)` instead of
// the inner counter -- so the inner loop ran once instead of three times.
function mix(h, v) { return Math.imul((h ^ (v | 0)) >>> 0, 16777619) >>> 0; }

function* gen(x, h) {
  let c = x & 7;
  const fs = [];
  try {
    for (let i = 0; i < 1; i++) {
      h = mix(h, i);
      h = mix(h, (yield (x | 0) + (c = c + 1 | 0)) ?? 4);
      try {
        try {
          let a = 0;
          do {
            a++;
            let b = 0;
            do {
              b++;
              h = mix(h, (h | 0) + (c = c + 1 | 0));
            } while (b < 3);
          } while (a < 2);
        } finally {
          h = mix(h, ~x & 0xffff);
        }
        let z = 0;
      } catch (e) {}
    }
  } catch (e) {}
  return h >>> 0;
}

function run(x) {
  let h = x | 0;
  const it = gen(x, h);
  let st = it.next(), k = 0;
  while (!st.done && k < 200) { h = mix(h, st.value); st = it.next(k++ % 5 ? k : undefined); }
  h = mix(h, st.done ? st.value : 1);
  return h >>> 0;
}
print(run(818), run(3));
