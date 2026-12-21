/**
 * findings row 18 (putown-define-1221): an own-define store the literal passes
 * left unfolded prints as `__hbc_defineOwn(o, k, v);` instead of `o.k = v;`.
 * Fold/no-fold checks that look for surviving store STATEMENTS read both: this
 * rewrites each statement-level define back to the store shape it stands for,
 * so a test still sees every surviving store (define or [[Set]]) and still
 * sees none where a rung folded it. Only whole `__hbc_defineOwn(...);` lines
 * are rewritten; the helper's own prelude text never matches.
 */
export function definesAsStores(code: string): string {
  return code.replace(/^(\s*)__hbc_defineOwn\((\w+), ("(?:[^"\\]|\\.)*"|\d+|\w+), (.*)\);$/gm, (_m, ind: string, o: string, k: string, v: string) => {
    if (k.startsWith('"')) {
      const name = JSON.parse(k) as string;
      return `${ind}${o}${/^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${k}]`} = ${v};`;
    }
    return `${ind}${o}[${k}] = ${v};`;
  });
}
