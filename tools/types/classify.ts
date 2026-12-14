// Spec 37 §5.2 diagnostic classifier (experiment version, §6).
//
// Pure: takes one tsc diagnostic already reduced to the facts the §5.2 table
// keys on and returns its class. The experiment scripts (e1-constructs.ts,
// measure.ts) do the TypeScript-API work of computing those facts.
//
// Classes: D (decompiler-bug candidate), G-* (inference gap), L (library
// boundary), A (source-faithful), S (our scaffolding).

export type TypeClass = "D" | "G-register" | "G-global" | "G-shape" | "G-field" | "G-implicit" | "G-other" | "L" | "A" | "S";

export interface DiagFacts {
  /** TypeScript diagnostic code, e.g. 2304. */
  readonly code: number;
  /** Source text of the diagnostic's span (the node tsc points at). */
  readonly spanText: string;
  /** The same code was reported for the fixture's original source (differential calibration). */
  readonly inSource: boolean;
  /** The span lies inside an hbc2js runtime helper (`__hbc_*`). */
  readonly inHelper: boolean;
  /** Related information points into a `node_modules/**\/*.d.ts`. */
  readonly relatedInLib: boolean;
  /** A syntactic (parser) diagnostic, not a semantic TS1xxx check like TS1345. */
  readonly syntactic: boolean;
  /** For an unbound name: the same file writes that name as a property
   *  (`"g"` in a defineProperty, `x.g = …`), i.e. a global created through the
   *  global object, which checkJs only sees when the code says `globalThis.g`. */
  readonly nameWrittenAsProperty: boolean;
}

/** An unsplit register binding as the emitter names them: `r1`, `r12_3`. */
const REGISTER = /(^|[^\w$])r\d+(_\d+)?(?![\w$])/;

export function isRegisterLike(text: string): boolean {
  return REGISTER.test(text);
}

/** Unbound names, const reassignment, duplicate declarations. */
const ALWAYS_D = new Set([2304, 2552, 2588, 2300, 2451]);
/** Contradictions that are D unless an unsplit register explains them. */
const D_UNLESS_REGISTER = new Set([2349, 2722, 2367, 2448, 2454]);
/** Assignability / operator errors: register polymorphism or a weak model. */
const ASSIGNABILITY = new Set([2322, 2345, 2362, 2363, 2365]);

export function classify(d: DiagFacts): TypeClass {
  if (d.inSource) return "A";
  if (d.inHelper) return "S";
  if (d.relatedInLib) return "L";
  if (d.code === 2698) return "A";
  if (d.syntactic) return "D";
  if (ALWAYS_D.has(d.code)) return d.nameWrittenAsProperty ? "G-global" : "D";
  const reg = isRegisterLike(d.spanText);
  if (d.code >= 1000 && d.code < 2000) return reg ? "G-register" : "D";
  if (D_UNLESS_REGISTER.has(d.code)) return reg ? "G-register" : "D";
  if (ASSIGNABILITY.has(d.code)) return reg ? "G-register" : "G-other";
  if (d.code === 2339) return /^this\s*\./.test(d.spanText) ? "G-field" : "G-shape";
  if (d.code >= 7000 && d.code < 8000) return "G-implicit";
  return "G-other";
}

/** Fact `nameWrittenAsProperty` for an unbound-name diagnostic on `name` in `text`. */
export function writtenAsProperty(text: string, name: string): boolean {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
  if (text.includes(`"${name}"`) || text.includes(`'${name}'`)) return true;
  const escaped = name.replace(/\$/g, "\\$");
  return new RegExp(`\\.${escaped}\\s*=(?!=)`).test(text);
}
