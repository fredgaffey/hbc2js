// land2-1213 gate (7.B constructs/920-inc-bigint-guard v98/v99): the
// hermes-dec oracle side renders Doubles with Python's repr(float), so NaN and
// the infinities are `nan`/`inf`/`-inf`, not JS's `NaN.0`/`Infinity.0`.
// Fixture 920 (incdec-1213) is the first construct with a NaN constant.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatHermesDecDouble } from "./normalize.ts";

test("land2-1213: the hermes-dec Double rendering follows Python repr for NaN and the infinities", () => {
  assert.equal(formatHermesDecDouble(NaN), "nan");
  assert.equal(formatHermesDecDouble(Infinity), "inf");
  assert.equal(formatHermesDecDouble(-Infinity), "-inf");
  assert.equal(formatHermesDecDouble(9007199254740992), "9007199254740992.0");
  assert.equal(formatHermesDecDouble(0.5), "0.5");
});
