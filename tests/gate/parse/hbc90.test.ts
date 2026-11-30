// Finding `hbc90-debuginfo-overrun`: corpus app a15 (HBC 90, RN 0.71) failed with
// E_SECTION_OVERRUN in debugInfo. Two version-90 facts were wrong: (1) the
// DebugInfoHeader and per-function DebugOffsets only grew their
// textifiedCallee/stringTable fields at facebook/hermes 498596068 (the v91 bump),
// so v<=90 has the 5-field header and 8-byte DebugOffsets; (2) v90 had no opcode
// table. Fixture: tests/fixtures/hbc90/ compiled by react-native@0.71.19's hermesc
// (tools/get-hermesc.sh 90).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHbc } from "../../../src/index.ts";
import { decodeModule } from "../../../src/disasm/decode.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = () => join(repoRoot(), "tests", "fixtures", "hbc90");
const load = (name: string) => new Uint8Array(readFileSync(join(dir(), name)));

test("hbc90: -O bundle parses as layout C with the hbc90 opcode table and decodes every function", () => {
  const m = parseHbc(load("hbc90-sample.hbc"));
  assert.equal(m.layout.version, 90);
  assert.equal(m.layout.layoutClass, "C");
  assert.equal(m.layout.opcodeTable, "hbc90");
  assert.equal(m.layout.debugOffsetsSize, 8);
  const d = [...decodeModule(m)];
  assert.equal(d.length, m.functions.length);
  // Observation oracle: the sorted opcode names RN 0.71.19's own
  // `hermesc -O -dump-bytecode source.js` prints for this source.
  const ours = d.flatMap((f) => f.instructions.map((i) => i.name)).sort();
  const theirs = readFileSync(join(dir(), "hbc90-sample.opcodes.txt"), "utf8").trim().split("\n").sort();
  assert.deepEqual(ours, theirs);
});

test("hbc90: -g bundle's 5-field DebugInfoHeader reads without overrun", () => {
  const m = parseHbc(load("hbc90-sample.g.hbc"));
  assert.equal(m.layout.opcodeTable, "hbc90");
  const di = m.debugInfo;
  assert.ok(di !== null);
  assert.deepEqual(di.filenames, ["source.js"]);
  assert.equal(di.textifiedCalleeOffset, null);
  assert.equal(di.stringTableOffset, null);
  assert.ok(di.debugDataSize > 0);
  for (const [i, f] of m.functions.entries()) {
    if (f.debugOffsets?.sourceLocations != null) assert.ok(f.debugOffsets.sourceLocations < di.debugDataSize, `fn ${i}`);
  }
});
