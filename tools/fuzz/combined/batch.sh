#!/bin/bash
# usage: batch.sh <from> <to> [cls|nocls]   one seed at a time; waits (bounded) while load1 > ${MAXLOAD:-12}
H=$(cd "$(dirname "$0")" && pwd)
for s in $(seq $1 $2); do
  for w in 1 2 3 4 5 6; do l=$(uptime | sed -E 's/.*load averages?: *([0-9.]+).*/\1/'); [ "${l%.*}" -lt ${MAXLOAD:-12} ] && break; sleep 20; done
  "$H/run.sh" $s ${3:-nocls}
done
