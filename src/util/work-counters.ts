// Deterministic framework work counters (docs: PERF-TESTS.md "counted-work
// gate"). Module state, test-read only, never consulted by a decision: the
// pass drivers, the parse guard and the printer add plain integers; only
// tests/gate/passes/pipeline-work.test.ts reads them. No imports, no env reads.
export interface WorkCounters {
  aSiteRounds: number;
  aMatchCalls: number;
  aIsoChecks: number;
  bSiteRounds: number;
  bStmtVisits: number;
  bStmtVisitsMaxFn: number;
  bMatchCalls: number;
  bBudgetStops: number;
  coldRegisterUses: number;
  coldRegisterUsesLen: number;
  coldExceptionLive: number;
  coldContinuation: number;
  parseCalls: number;
  parseBytes: number;
  printStmtMisses: number;
}

function zero(): WorkCounters {
  return {
    aSiteRounds: 0,
    aMatchCalls: 0,
    aIsoChecks: 0,
    bSiteRounds: 0,
    bStmtVisits: 0,
    bStmtVisitsMaxFn: 0,
    bMatchCalls: 0,
    bBudgetStops: 0,
    coldRegisterUses: 0,
    coldRegisterUsesLen: 0,
    coldExceptionLive: 0,
    coldContinuation: 0,
    parseCalls: 0,
    parseBytes: 0,
    printStmtMisses: 0,
  };
}

export const workCounters: WorkCounters = zero();

export interface PassWork {
  rounds: number;
  matches: number;
}

/** Per-pass (name -> rounds, matches), summed over both stages. */
export const workByPass: Map<string, PassWork> = new Map();

/** The entry for `name`, created on first use. */
export function passWork(name: string): PassWork {
  let e = workByPass.get(name);
  if (e === undefined) workByPass.set(name, (e = { rounds: 0, matches: 0 }));
  return e;
}

export function resetWorkCounters(): void {
  Object.assign(workCounters, zero());
  workByPass.clear();
}

export function snapshotWorkCounters(): Readonly<WorkCounters> & { readonly byPass: Record<string, PassWork> } {
  const byPass: Record<string, PassWork> = {};
  for (const k of [...workByPass.keys()].sort()) byPass[k] = { ...workByPass.get(k)! };
  return { ...workCounters, byPass };
}
