#!/bin/bash
# usage: run.sh <seed> [cls|nocls] [nfuncs]
# gen -> per version: hermesc -> Hermes VM (oracle) -> decompile -> node -> compare to VM output.
# HBC 84 has no VM here: its decompiled output is compared with the v94 VM run of the same source.
H=$(cd "$(dirname "$0")" && pwd)
R=$(git -C "$H" rev-parse --show-toplevel)
D=${OUT:-$R/local/fuzz-combined}; mkdir -p "$D"
s=$1; m=${2:-nocls}; b=$D/s$s$m
TO=$(command -v timeout || command -v gtimeout); TO=${TO:+$TO 60}
node "$H/combined.cjs" "$s" "$m" ${3:-8} > "$b.cjs"
$TO node "$b.cjs" > "$b.exp" 2>&1 || { echo "s$s$m NODE-FAIL $(head -c 200 "$b.exp")"; exit; }
if [ "$m" = cls ]; then dv="98 99"; else dv="84 94 96 98 99"; fi
for v in ${VERS:-$dv}; do
  "$R/tools/hermesc/v$v/hermesc" -emit-binary -out="$b.v$v.hbc" "$b.cjs" 2>"$b.v$v.cerr" || { echo "s$s$m v$v COMPILE-FAIL $(head -c 200 "$b.v$v.cerr")"; continue; }
  vm=$v; [ -x "$R/tools/hermes-vm/v$v/bin/hermes" ] || vm=94
  if [ $vm = $v ]; then $TO "$R/tools/hermes-vm/v$v/bin/hermes" "$b.v$v.hbc" > "$b.v$v.vm" 2>&1
  else "$R/tools/hermesc/v$vm/hermesc" -emit-binary -out="$b.vm$vm.hbc" "$b.cjs" 2>/dev/null; $TO "$R/tools/hermes-vm/v$vm/bin/hermes" "$b.vm$vm.hbc" > "$b.v$v.vm" 2>&1; fi
  (cd "$R" && $TO node --experimental-strip-types --no-warnings src/cli.ts decompile "$b.v$v.hbc" $DFLAGS) > "$b.v$v.dec.cjs" 2>"$b.v$v.derr" || { echo "s$s$m v$v DECOMP-FAIL $(tail -c 200 "$b.v$v.derr")"; continue; }
  $TO node "$b.v$v.dec.cjs" > "$b.v$v.out" 2>&1
  if cmp -s "$b.v$v.vm" "$b.v$v.out"; then r=OK; else r=DIFF; fi
  cmp -s "$b.exp" "$b.v$v.vm" || r="$r(vm!=node)"
  echo "s$s$m v$v $r"; [ "$r" != "${r#DIFF}" ] && diff "$b.v$v.vm" "$b.v$v.out" | head -6
done
