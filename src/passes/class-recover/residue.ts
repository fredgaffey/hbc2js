// class-recover: the prototype-read residue (spec 24 section 12b,
// classbase-1213). Pure; not wired yet -- the compute lane makes `match.ts`'s
// member scan absorb (delete) it and `check.ts` accept the deletion.
//
// When nothing keeps the prototype live, hermesc gives CreateBaseClass /
// CreateDerivedClass ONE register for both destinations (section 1.4, F24-3).
// Since F24-3 the emitter keeps the prototype read as a bare statement,
// `Base2.prototype;`, right after the head. It is dead: a class constructor's
// `prototype` is an own, non-writable, non-configurable data property, so the
// read runs no code and cannot throw. Today it ends the member scan, so the
// static installs after it are never seen and the group refuses `no-members`
// (fixture 67's `Base`/`Super`, fixture 81's `A`).
import type { Stmt } from "../ast.ts";

/** `<alias>.prototype;` -- an expression statement that only reads the
 *  `prototype` of a register currently holding the class constructor. */
export function isPrototypeReadResidue(s: Stmt, ctorAliases: ReadonlySet<string>): boolean {
  if (s.k !== "expr") return false;
  const e = s.expr;
  if (e.k !== "member" || e.computed || e.prop.k !== "lit" || e.prop.text !== "prototype") return false;
  return e.obj.k === "ident" && ctorAliases.has(e.obj.name);
}
