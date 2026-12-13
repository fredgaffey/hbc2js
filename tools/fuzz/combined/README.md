# Combined random-program generator

Differential fuzzing of the decompiler against the Hermes VM. `combined.cjs`
mixes three feature sets inside the same function: control flow with
generators, labelled loops, for-in/for-of and destructuring defaults;
exception-heavy try/catch/finally with jumps out of `finally`; and closures
over loop variables, arrow/IIFE/default-parameter closures, and (in `cls`
mode) class methods with private fields, `super` and static members. A
function may be a plain function, a generator driven by `next`/`throw`/
`return`, or a (generator) class method. Output goes through the Hermes
`print` global, shimmed to `console.log` under Node.

    node combined.cjs <seed> [cls|nocls] [nfuncs] [onlyK]   # print a program
    ./run.sh <seed> [cls|nocls]          # compile, VM, decompile, compare
    ./batch.sh <from> <to> [cls|nocls]   # one seed at a time, waits while load1 > MAXLOAD (12)
    V=94 ./pred.sh prog.cjs              # exit 0 iff decompiled output != VM output
    V=94 node reduce.cjs in.cjs out.cjs  # greedy statement reducer under pred.sh

`run.sh` compiles with `tools/hermesc/v<N>`, runs `tools/hermes-vm/v<N>` as
the oracle (HBC 84 has no VM here; its output is compared with the v94 VM run
of the same source) and the decompiled output under Node. Default versions:
84/94/96/98/99 for `nocls`, 98/99 for `cls`. Outputs land in
`local/fuzz-combined/` (gitignored; override with `OUT=`). A `(vm!=node)` tag
marks programs where Hermes itself differs from Node (no per-iteration `let`
binding, unmapped `arguments`, hermesc v84/v94 miscompiles); only the VM
comparison counts. Isolate a divergent function with `onlyK` before reducing.
