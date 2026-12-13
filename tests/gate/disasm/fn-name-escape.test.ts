// land15-1214: canonical mode is pure ASCII (docs/specs/02-disassembler.md
// section 6.2), and that includes function names. Fixture 1260 names a function
// with a lone surrogate key ("\ud800"); the header line and every `fN "name"`
// operand printed it raw, so the output was not ASCII and could not even be
// written to a UTF-8 golden faithfully (the file held U+FFFD).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHbc } from "../../../src/index.ts";
import { printModule } from "../../../src/disasm/print.ts";
import { repoRoot } from "../../support/paths.ts";

for (const v of [84, 94, 96, 98, 99]) {
  test(`land15-1214: canonical disasm escapes function names like strings (1260 v${v})`, () => {
    const bytes = readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "1260-fn-name-non-identifier-key", `v${v}.hbc`));
    const chunks: string[] = [];
    printModule(parseHbc(new Uint8Array(bytes)), { write: (s: string): boolean => (chunks.push(s), true) } as NodeJS.WritableStream, { mode: "canonical", moduleName: "m" });
    const out = chunks.join("");
    assert.match(out, /^function #\d+ "\\ud800" /m, "header line escapes the lone surrogate");
    assert.match(out, /CreateClosure\s+r\d+, r\d+, f\d+ "\\ud800"/, "f operand escapes the lone surrogate");
    assert.ok(/^[\x00-\x7f…]*$/.test(out), "canonical output is ASCII (plus the truncation ellipsis)");
  });
}
