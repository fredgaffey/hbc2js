# Pending construct fixtures

RED repros for open docs/BUGS.md rows, staged here (not under `constructs/`)
because `tests/gate/decompile/equivalence.test.ts` runs every construct fixture
and a known-RED one would fail the gate. Each directory is a complete construct
fixture (`source.js`, `expected.txt`, `licence.txt`, `vNN.hbc` built by
`tests/fixtures/build.sh` before the move). The worker who fixes the row moves
the directory into `tests/fixtures/constructs/` in the same commit as the fix,
keeping its number. Triage notes: docs/BUGS-TRIAGE-1213.md.
