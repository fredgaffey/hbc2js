# VM devirtualization: research notes and plan (backlog, D38)

Status: **backlog**. This work starts after the readability ladder reaches the top.
First web survey: 2026-12-21. Phase 0 verifies every source below against the
primary text before anything is cited in a paper.

## 1. Problem

A virtualization obfuscator compiles a program into a custom bytecode with its
own instruction set, and ships an interpreter (a dispatch loop over handler
functions) plus the bytecode as data. hbc2js today decompiles the interpreter
faithfully, but the protected logic stays opaque: it is the contents of a
numeric array, not code.

Devirtualization is decompilation of an *unknown* instruction set. Hermes is
itself a virtual machine with a documented instruction set, so hbc2js already
solves the known-ISA case. The new parts are:

1. **ISA discovery:** recover each handler's semantics, including when the
   opcode numbering is shuffled per build and handlers are duplicated or merged.
2. **Lifting:** translate the custom bytecode into hbc2js's IR.
3. **Reuse:** the existing structurer, pass ladder and emitter do the rest.
4. **Verification:** the equivalence harness checks the recovered program
   against the protected original, by trace comparison on recorded inputs.
   This is evidence on those inputs, not a proof. The three-valued result
   (EQUIVALENT / DIVERGENT / INCONCLUSIVE) is reported as-is.

The limit: by Rice's theorem, no devirtualizer handles every possible
protector. The target is large families of real-world designs, with measured
coverage.

## 2. Prior art (first pass; verify in phase 0)

### 2.1 Native-code devirtualization: an active field

- Salwan, Bardin, Potet, "Symbolic deobfuscation: from virtualized code back to
  the original", DIMVA 2018. Taint plus symbolic execution plus simplification.
  920 Tigress-protected samples; distinguishes per-input correctness from
  completeness.
  <https://triton-library.github.io/files/DIMVA2018-deobfuscation-salwan-bardin-potet.pdf>
- Pushan, "Trace-Free Deobfuscation of Virtualization-Obfuscated Binaries",
  arXiv 2603.18355 (an NDSS listing; confirm the year). 1,000 Tigress hash
  functions; validation by CFG isomorphism plus I/O testing.
  <https://arxiv.org/html/2603.18355>
- VMSpec, a decompiler-based approach against VM obfuscation, arXiv 2610.29566.
  <https://arxiv.org/html/2610.29566v1>
- VMPredator, core-structure-based deobfuscation of commercial VMs, arXiv
  2605.30902. <https://arxiv.org/pdf/2605.30902>
- Deobfuscation of virtualization-obfuscated code through symbolic execution,
  ICICS 2017. <https://cs.gmu.edu/~zeng/papers/deobfuscation-icics2017.pdf>
- Thalium, LLVM-based automatic deobfuscation of virtualized binaries
  (internship report). <https://blog.thalium.re/posts/misc/llvm-powered-devirtualization/internship-report.pdf>
- hackyboiz, LLVM-based VMProtect devirtualization (2025).
  <https://hackyboiz.github.io/2025/09/11/banda/LLVM_based_VMP/en/>
- XuanJia, a virtualization-based obfuscator (the protection side), arXiv
  2601.10261. <https://arxiv.org/pdf/2601.10261>
- Also to verify: Rolles, "Unpacking Virtualization Obfuscators" (WOOT 2009);
  Coogan, Lu, Debray (CCS 2011); Yadegari et al. (IEEE S&P 2015); Blazytko et al.,
  Syntia (USENIX Security 2017).

Common evaluation: Tigress-generated samples, mostly hash-style programs, since
their deterministic I/O makes equivalence testing easy.

### 2.2 JavaScript VM protection ("JSVMP")

- **The protection side** is established: commercial JSVMP products, and
  open-source implementations usable as public test material:
  - sanex3339/jsvm, <https://github.com/sanex3339/jsvm/>: a stack RISC VM, 24
    opcodes, with a JS-to-bytecode compiler;
  - baishuijianjia/jsvmp, <https://github.com/baishuijianjia/jsvmp>;
  - 2833844911/cy_jsvmp, <https://github.com/2833844911/cy_jsvmp>: ES5 to VMP,
    part of ES6.

  Check each licence before using it.
- **Origin of the term:** the concept is attributed to Kuang Kaiyuan's 2018
  master's thesis (Northwest University, China) on WebAssembly-based JavaScript
  code virtualization, which hides the interpreter in Wasm.
  <https://pub-df7ca5ef070b4d47a2a7c8b98941cb71.r2.dev/Research%20and%20Implementation%20of%20JavaScript%20Code%20Virtualization%20Protection%20Method%20Based%20on%20WebAssembly.pdf>
  A related English paper: "Leveraging WebAssembly for Numerical JavaScript Code
  Virtualization" (JSPro).
  <https://www.researchgate.net/publication/337263728_Leveraging_WebAssembly_for_Numerical_JavaScript_Code_Virtualization>
- **Recovery side, practitioner work only, mostly in Chinese** (search terms:
  jsvmp 还原, jsvmp 插桩, jsvmp 反编译).
  - The goal is "纯算法还原" (pure-algorithm restoration): extract one function
    (typically a request-signing routine) and reimplement it. Not whole-program
    recovery.
  - Method: instrument (插桩) the interpreter's dispatch point, log opcode, stack
    and operands per step, and rebuild expression trees from the log. Variants
    dump memory after the bytecode is decrypted, or reimplement the
    interpreter.
  - Correctness is checked only by "the reimplemented function's output is
    accepted".
  - Sources:
    - <https://blog.csdn.net/liberty888/article/details/134465185>
    - <https://blog.csdn.net/qq_43580271/article/details/146989969>
    - <https://blog.csdn.net/PengXing_Huang/article/details/149290539>
    - <https://blog.csdn.net/liu_yueyang/article/details/149280146>
    - <https://ask.csdn.net/questions/9058213>
  - English walkthrough of a manual approach (lower opcodes to an expression IR,
    shadow-execute with abstract values):
    <https://scrappey.com/qa/reverse-engineering/how-to-devirtualize-a-javascript-vm>
- **AI-assisted tooling:** many skill/MCP packs trace and extract algorithms.
  None found that decompiles JSVMP bytecode back to complete source. Index:
  <https://github.com/DiscoverBox/awesome-ai-reverse>
- **JavaScript deobfuscation research** targets naming, string and control-flow
  obfuscation, not VMs:
  - CASCADE (Google), arXiv 2507.17691;
  - JsDeObsBench, arXiv 2506.20170;
  - Beste et al. 2025, LLMs for code deobfuscation;
  - "From Obfuscated to Obvious", arXiv 2512.14070.

### 2.3 Hermes and React Native

- No protector that virtualizes Hermes bytecode was found. The usual React
  Native protection is javascript-obfuscator run before hermesc (string arrays,
  control-flow flattening, renaming).
- Related decompilers:
  - hermes-dec (AGPL; behaviour oracle only, never a code source, per
    CLAUDE.md);
  - hbctool;
  - Symbiotic Security's hermes-decomp (Rust, open source). Their July 2026
    write-up claims HBC 40–99 and validation by recompile plus re-execute on 359
    programs across 11 compilers, with generator functions only partial.
    <https://www.symbioticsec.ai/blog/hermes-bytecode-decompiler-research>

### 2.4 The gap

| | JSVMP practitioners | Native devirtualization research | This track |
|---|---|---|---|
| Language | JavaScript | x86/ARM | JavaScript (Hermes and plain JS) |
| Recovers | One function, manually | Whole program, automatically | Whole program, automatically |
| Verification | Output accepted | I/O tests, CFG isomorphism | Per-function trace equivalence plus a ground-truth corpus |

As of the first pass: no academic work on automatic, verified devirtualization
of JavaScript VMs was found. CNKI was not searchable; phase 0 must check it, and
the Chinese practitioner literature in full, before any "first" claim.

## 3. Plan

Data: public or synthetic only for anything published. Scanning the local app
collection is allowed for measurement; those results stay in `local/`.

0. **Survey** (Sonnet). Verify every source above, add CNKI and the Chinese
   practitioner literature, and answer whether automatic, verified JSVMP
   devirtualization is open. Output: this file, updated, with `verified` marks.
1. **Ground-truth corpus.** Our own virtualizer under `tools/vm-devirt/`:
   JS source → custom bytecode plus interpreter → hermesc. Knobs:
   - per-build opcode shuffling;
   - duplicated and merged handlers;
   - encoded bytecode;
   - stack vs register machine;
   - nested VMs.

   Every fixture keeps its source. Add the open-source JSVMPs from §2.2 as a
   second, independent corpus.
2. **Detection rung.** Recognise the interpreter shape (a dispatch over
   `code[pc++]`, a handler table, a data blob) and annotate it. Scan as lb-sched
   jobs: the corpus, public OSS apps, and the local collection (results local).
3. **Dynamic.** Run the equivalence harness's VM trace on the interpreter, and
   record the handler sequence with operands and stack effects. This is the
   automated form of the practitioners' instrumentation method.
4. **Static lifting.** Infer handler semantics (symbolic summaries, with
   program synthesis as the fallback), lift the custom bytecode to hbc2js IR,
   run the ladder, and check with `equiv` against the protected original.
   Score per knob on the phase-1 corpus.
5. **Generalisation** (stretch). Emit a SLEIGH processor spec from the
   recovered ISA so Ghidra-family tools can decompile the bytecode, and test the
   method on a native-code VM corpus (Tigress).

## 4. Paper notes

Contribution candidates:
- automatic devirtualization of JavaScript VMs;
- verification by trace equivalence against the protected original;
- a public, reproducible ground-truth corpus with per-knob scores.

Motivation: analysis of obfuscated web and mobile code, including malware and
supply-chain analysis.

Evidence rules from day one:
- dated measurements;
- fixed corpus versions;
- every number reproducible by a committed script;
- public or synthetic data only.
