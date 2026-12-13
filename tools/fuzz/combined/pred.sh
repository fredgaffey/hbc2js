#!/bin/bash
# pred.sh file.cjs -> exit 0 iff the decompiled HBC ${V:-94} output differs from the Hermes VM output
# (HBC 84: VM of v94 on the same source). Rejects candidates that hit ReferenceError/TypeError-at-load noise.
H=$(cd "$(dirname "$0")" && pwd); R=$(git -C "$H" rev-parse --show-toplevel)
f=$(cd "$(dirname "$1")" && pwd)/$(basename "$1"); b=${f%.cjs}; v=${V:-94}
TO=$(command -v timeout || command -v gtimeout); TO=${TO:+$TO 30}
"$R/tools/hermesc/v$v/hermesc" -emit-binary -out="$b.p.hbc" "$f" 2>/dev/null || exit 2
vm=$v; [ -x "$R/tools/hermes-vm/v$v/bin/hermes" ] || { vm=94; "$R/tools/hermesc/v94/hermesc" -emit-binary -out="$b.pvm.hbc" "$f" 2>/dev/null || exit 2; }
$TO "$R/tools/hermes-vm/v$vm/bin/hermes" "$b.p$([ $vm = $v ] || echo vm).hbc" > "$b.p.vm" 2>&1 || exit 2
(cd "$R" && $TO node --experimental-strip-types --no-warnings src/cli.ts decompile "$b.p.hbc" $DFLAGS) > "$b.p.dec.cjs" 2>/dev/null || exit 3
$TO node "$b.p.dec.cjs" > "$b.p.out" 2>&1
grep -qE "ReferenceError|is not defined|SyntaxError" "$b.p.vm" "$b.p.out" && exit 1
cmp -s "$b.p.vm" "$b.p.out" && exit 1; exit 0
