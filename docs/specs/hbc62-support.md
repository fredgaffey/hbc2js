# HBC 62 support (design note, not implemented)

Finding `hbc62-unsupported-layout`: corpus app a14 (RN 0.61, HBC 62) fails with
`E_LAYOUT_NO_CANDIDATE`. Version 62 is facebook/hermes `v0.2.1` (2019-09-12;
62 spans `ae0bc93f4`..`8eb59230c^`). All facts below come from the MIT sources
at `v0.2.1` and from the a14 header bytes. Assessed 2026-11-30: clearly more work
than v90 (which was one opcode table plus a debug-header boundary), so it was
not half-implemented.

## What differs from v84 (class B)

1. **File header** (`BytecodeFileFormat.h`): 16 `uint32` counts, not 17. There
   is no `functionSourceCount`, and the field at offset 0x54 is
   `cjsModuleOffset` (first module id of the segment), not `segmentID`.
   `padding[31]`, not `[27]`. Our class A model (17 counts, 27 padding) is wrong
   for 62, which is why P1 rejects a14.
2. **No footer.** `BytecodeFileFooter` (20-byte SHA-1) does not exist yet: a14's
   `fileLength` equals the file size and the debug info runs to EOF. The section
   map and the footer check must accept a footer-less class.
3. **Tables**: `identifierTranslations` instead of `identifierHashes` (same
   width, different meaning). `cjsModuleTableStatic` is `uint32[]`, not
   `(uint32, uint32)` pairs. No function-source table, no BigInt table.
4. **Function header**: same `FUNC_HEADER_FIELDS` bit layout as v84 (16-byte
   small header), but the flags byte has no `hasAsync`.
5. **Debug info**: 5-field `DebugInfoHeader` with `lexicalDataOffset` and 8-byte
   `DebugOffsets`, both already handled ("legacy" shape).
6. **Opcodes**: 177 (152 macros, 25 of them `DEFINE_JUMP_n`) against 185 at v84.
   `Unreachable` is not opcode 0 yet, so every number shifts. v62 lacks
   `IteratorBegin/Next/Close`, `CreateAsyncClosure[LongIndex]`,
   `GetBuiltinClosure`, `CallBuiltinLong`, `LoadConstEmpty`, `ThrowIfEmpty`
   and the asm.js `Add32/Sub32/Mul32/Divi32/Divu32/Load*/Store*` group. It has
   `ThrowIfUndefinedInst` instead of `ThrowIfEmpty`. So `for..of` and spread are
   lowered differently (no iterator opcodes), there is no async, and TDZ checks
   use a different sentinel.
7. **Builtins** live at `include/hermes/Inst/Builtins.def` (70 entries), not
   `FrontEndDefs/`, so `tools/gen-tables/vendor.sh` needs a path switch.

## What it would take

- A new layout class ("A0": 16 counts, padding 31, no footer, cjs `uint32`
  table) in `src/parse/header.ts`, `layout.ts` and `sections.ts`, with P1/P2
  probes, plus tests on hand-built headers and the real a14 bundle.
- Vendor `v0.2.1` as `hbc62` (with the Builtins.def path switch) and generate
  the table.
- Decoder/emitter: `ThrowIfUndefinedInst`, plus checking that every structure
  rung matches the pre-iterator `for..of`/spread lowering (its own lowering
  catalogue pass: compile constructs, compare, add rung variants).
- A compiler for fixtures. `hermes-engine@0.2.1` (npm, about 145 MB unpacked)
  is the candidate. Whether it ships a standalone host `hermesc` has not been
  checked. Without one, the only test oracles are a14 itself and hand-built
  bytes.

Estimate: parse and disasm take about 2-3x the v90 work. Decompilation parity
(the lowering differences in item 6) is a separate lane-sized item.
