// src/deps/embedded-owner.ts — embedded-package reattribution
// (docs/DEPS.md "Embedded packages").
//
// A signature built from a whole Metro bundle without module paths (the
// starter DB's react-native@<ver> files) holds a copy of every package that
// bundle pulled in: react, @babel/runtime helpers, invariant, ... Hash
// ownership then names the big package for code that is really a smaller
// one's, e.g. react's index / production build / jsx-runtime on
// rn-template-0.72 (152/153/192/193). `own(react-native)` gains those
// modules and the export's S2 sees extra react-native boundary modules.
//
// When package P's signature EMBEDS package Q (counting only hashes the
// target holds, Q is the smaller of the two and at least half of Q's are
// also in P), a module
// currently owned by P moves to Q on one of three pieces of evidence,
// iterated to a fixed point:
//   E1 function evidence: Q holds >= 3 of the module's sizeable functions,
//      and at least a fifth of them (react's production build: its factory
//      hash differs from react's own signature, its nested functions don't);
//   E2 re-export shim: the module has exactly one dependency, that
//      dependency is Q's, and Q also claims the module's factory hash (a
//      `module.exports = require(x)` shim hashes the same in every package,
//      so only its target tells whose it is);
//   E3 package-internal: every dependency is Q's, every importer is a
//      module whose factory hash Q claims (reached only through Q's shims),
//      and some shim is itself imported by a module P does not own.
// A module without any Q signature evidence (an @babel/runtime helper when
// the DB has no @babel/runtime signature) never moves: there is nothing to
// move it to. `owners` is reordered (Q's entries first), never filtered.

export interface EmbeddedOwnerModule {
  readonly localModuleId: number | null;
  readonly depIds: readonly number[];
  /** Exact-hash keys of the module's factory (every scheme). */
  readonly factoryKeys: readonly string[];
  /** Exact-hash keys of each sizeable function the module creates (factory included). */
  readonly sizeableFunctionKeys: readonly (readonly string[])[];
  /** Current owners, `pkg@version`, best first. */
  readonly owners: readonly string[];
}

export interface EmbeddedOwnerInput {
  readonly modules: readonly EmbeddedOwnerModule[];
  /** Package NAMES (non-baseline) whose signature holds this exact-hash key. */
  readonly claimants: (key: string) => readonly string[];
  /** Every exact-hash key of a package's (non-baseline) signatures that the target also holds. */
  readonly packageKeys: (pkg: string) => ReadonlySet<string>;
  /** Owner names that never take part (toolchain baselines). */
  readonly isBaseline: (pkg: string) => boolean;
  /** `pkg@version` label for a package that claims none of a moved module's hashes. */
  readonly ownerLabel: (pkg: string) => string;
}

export const EMBED_FRACTION = 0.5;
export const MIN_FUNCTION_EVIDENCE = 3;
export const MIN_FUNCTION_SHARE = 0.2;

export const pkgName = (owner: string): string => owner.slice(0, owner.lastIndexOf("@"));

/** New owner list per module index (only for modules that moved). */
export function reattributeEmbedded(input: EmbeddedOwnerInput): Map<number, { readonly owners: string[]; readonly embeddedIn: string }> {
  const { modules, claimants, packageKeys, isBaseline, ownerLabel } = input;
  const embedsMemo = new Map<string, boolean>();
  const embeds = (p: string, q: string): boolean => {
    if (p === q) return false;
    const k = `${p}\u0000${q}`;
    let r = embedsMemo.get(k);
    if (r === undefined) {
      const pk = packageKeys(p);
      const qk = packageKeys(q);
      let shared = 0;
      for (const h of qk) if (pk.has(h)) shared++;
      r = qk.size > 0 && qk.size < pk.size && shared >= EMBED_FRACTION * qk.size;
      embedsMemo.set(k, r);
    }
    return r;
  };
  const claimsAny = (keys: readonly string[], q: string): boolean => keys.some((k) => claimants(k).includes(q));

  const indexById = new Map<number, number>();
  modules.forEach((m, i) => {
    if (m.localModuleId !== null) indexById.set(m.localModuleId, i);
  });
  const importers = new Map<number, number[]>();
  modules.forEach((m, i) => {
    for (const d of m.depIds) {
      const j = indexById.get(d);
      if (j === undefined) continue;
      let l = importers.get(j);
      if (l === undefined) importers.set(j, (l = []));
      l.push(i);
    }
  });
  const cur: (string | null)[] = modules.map((m) => m.owners.map(pkgName).find((p) => !isBaseline(p)) ?? null);
  const host: (string | null)[] = cur.slice();

  // E1: once, from signature evidence alone.
  modules.forEach((m, i) => {
    const p = cur[i] ?? null;
    if (p === null) return;
    const counts = new Map<string, number>();
    for (const keys of m.sizeableFunctionKeys) {
      const names = new Set(keys.flatMap((k) => claimants(k)));
      for (const q of names) if (q !== p && !isBaseline(q)) counts.set(q, (counts.get(q) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestCount = 0;
    for (const [q, n] of [...counts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (n < MIN_FUNCTION_EVIDENCE || n < MIN_FUNCTION_SHARE * m.sizeableFunctionKeys.length || !embeds(p, q)) continue;
      if (n > bestCount) {
        best = q;
        bestCount = n;
      }
    }
    if (best !== null) cur[i] = best;
  });

  // E2 / E3: graph propagation to a fixed point (each module moves at most once).
  let changed = true;
  while (changed) {
    changed = false;
    modules.forEach((m, i) => {
      const p = cur[i] ?? null;
      if (p === null || p !== (host[i] ?? null)) return;
      const deps = m.depIds.map((d) => indexById.get(d)).filter((j): j is number => j !== undefined);
      if (deps.length === 0 || deps.length !== m.depIds.length) return;
      const q = cur[deps[0]!] ?? null;
      if (q === null || q === p || !embeds(p, q) || !deps.every((j) => cur[j] === q)) return;
      const e2 = deps.length === 1 && claimsAny(m.factoryKeys, q);
      const imp = importers.get(i) ?? [];
      // E3 also needs the Q shims to be entered from outside P: a shim chain
      // only P's own modules reach is P's dependency (rn-template:
      // use-sync-external-store's shim, 414/415, requires only react).
      const e3 = imp.length > 0 && imp.every((j) => claimsAny(modules[j]!.factoryKeys, q)) && imp.some((j) => (importers.get(j) ?? []).some((k) => (cur[k] ?? null) !== p));
      if (e2 || e3) {
        cur[i] = q;
        changed = true;
      }
    });
  }

  const out = new Map<number, { readonly owners: string[]; readonly embeddedIn: string }>();
  modules.forEach((m, i) => {
    const q = cur[i] ?? null;
    const p = host[i] ?? null;
    if (q === null || p === null || q === p) return;
    const own = m.owners.filter((o) => pkgName(o) === q);
    out.set(i, { owners: [...(own.length > 0 ? own : [ownerLabel(q)]), ...m.owners.filter((o) => pkgName(o) !== q)], embeddedIn: p });
  });
  return out;
}
