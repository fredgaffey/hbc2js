// public-fields checker -- spec 24 section 13.4 (design: parked-followups
// Item 1 section 1.6).
//
// (1) Independent re-derivation: `foldAll(before)` must equal `after`.
// (2) The class-definition effect sequence is UNCHANGED: a lifted
//     initialiser is an INSTANCE field initialiser, which runs per
//     construction and is not a definition-time effect (`classDefinitionParts`).
// (3) Every non-constant instance field initialiser in a class this rung
//     changed is re-proved closed over the ORIGINAL constructor (L3),
//     `this`-free (L4)
//     and free of direct `eval`, on its own -- not trusted from the matcher.
// (4) Each such class's public field keys are exactly its seed's keys in
//     seed order.
// (5) No new free name (`Object` goes away) and the result parses.
import type { Expr, Stmt } from "../ast.ts";
import { effectSequence, freeNames, parses, seededDefineOf } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { envOf, foldAll, initialiserSafe, keyName } from "./match.ts";

type ClassExpr = Extract<Expr, { k: "class" }>;

const ctorOf = (cls: ClassExpr): Extract<Expr, { k: "func" }> | null => {
  const m = cls.members.find((x) => x.kind === "method" && !x.static && x.key.k === "ident" && x.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value : null;
};

const seedKeys = (cls: ClassExpr): readonly string[] | null => {
  const ctor = ctorOf(cls);
  if (ctor === null) return null;
  for (const s of ctor.body) {
    if (s.k === "comment" || s.k === "directive" || s.k === "decl") continue;
    const seed = seededDefineOf(s);
    return seed === null ? null : seed.props.map((p) => ("key" in p ? keyName(p.key) ?? "" : ""));
  }
  return null;
};

/** Per folded pair: the public field keys are the seed's keys in order, and
 *  every non-constant initialiser is closed over the ORIGINAL constructor
 *  (its params and locals: review F2 -- the rewritten one has lost the
 *  claimed registers, and a dropped one binds nothing), `this`-free and
 *  free of direct eval. */
export function checkClasses(beforeClasses: readonly ClassExpr[], afterClasses: readonly ClassExpr[]): string | null {
  if (beforeClasses.length !== afterClasses.length) return "public-fields changed the number of classes";
  for (let i = 0; i < afterClasses.length; i++) {
    const b = beforeClasses[i]!;
    const a = afterClasses[i]!;
    if (a === b) continue;
    const keys = seedKeys(b);
    if (keys === null) return `public-fields changed class ${i}, which has no seeded constructor`;
    const ctor = ctorOf(b)!;
    const ctorBody = ctor.body;
    const params = ctor.params.map((p) => p.name);
    const publicFields = a.members.filter((m) => m.kind === "field" && !m.static && !(m.key.k === "lit" && m.key.text.startsWith("#")));
    const names = publicFields.map((m) => (m.key.k === "lit" ? keyName(m.key.text) : null));
    if (JSON.stringify(names) !== JSON.stringify(keys)) return `public-fields declared fields ${JSON.stringify(names)}, not the seed keys ${JSON.stringify(keys)} in order`;
    for (const m of publicFields) {
      if (m.value === null || m.value.k === "lit") continue;
      if (!initialiserSafe(m.value, ctorBody, params)) return "public-fields lifted an initialiser that reads a constructor local, `this`, `arguments`, `super`, `new.target` or direct eval";
    }
  }
  return null;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const rebuilt = foldAll(before, envOf(ctx));
  if (rebuilt.folded.length === 0) return { ok: false, reason: "public-fields produced no class to re-derive" };
  if (JSON.stringify(rebuilt.after) !== JSON.stringify(after)) return { ok: false, reason: "public-fields rewrote the site differently from its own re-derivation" };
  if (JSON.stringify(effectSequence(after)) !== JSON.stringify(effectSequence(before))) return { ok: false, reason: "public-fields changed the class-definition effect sequence" };
  const bad = checkClasses(rebuilt.pairs.map((p) => p.before), rebuilt.pairs.map((p) => p.after));
  if (bad !== null) return { ok: false, reason: bad };
  const beforeFree = freeNames(before);
  for (const name of freeNames(after)) if (!beforeFree.has(name)) return { ok: false, reason: `public-fields introduced the free name ${name}` };
  if (!parses(after)) return { ok: false, reason: "public-fields produced a body that does not parse" };
  return { ok: true };
}
