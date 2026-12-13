/** The boot host's fact vocabulary (design boothost-C §1, landing plan BH1):
 *  everything the stub host knows about a device's native side, as a closed,
 *  JSON-serialisable union. KNOWN facts (catalog.ts) hold unconditionally;
 *  RULES derive more from the original bundle's text. fold.ts folds both,
 *  plus the per-app override (data, never code), into a NativeManifest. */

export type NativeConstants = Readonly<Record<string, unknown>>;

/** A value the host stands in: a recording host object (the prelude's
 *  hostStub kinds) or a plain value, deep-copied per read. */
export type HostValue =
  | { readonly stub: "jsi" | "bridge" | "fn" | "emptyFn" }
  | { readonly json: unknown };

export interface InstallerFact {
  readonly kind: "installer";
  /** Suffix-match on the stub's dotted name; "" matches any module (today's
   *  generic `install()` arm: any stub's install() defines every name). */
  readonly module: string;
  readonly method: string;
  /** Defined at the call, in order, each only if still undefined. */
  readonly installs: readonly { readonly name: string; readonly value: HostValue }[];
  readonly returns: "true" | "void" | "stub";
}

export type HostFact =
  /** The module is linked (present), with its own constants. Among rule
   *  facts the first one for a name wins; an override replaces it. */
  | { readonly kind: "module"; readonly name: string; readonly constants?: NativeConstants }
  /** The module is not linked on the stub device (iOS-only, debug-only),
   *  whatever the bundle's evidence says; only an override can add it. */
  | { readonly kind: "absent"; readonly name: string }
  /** Constants a module carries once it is present; never makes it present.
   *  Precedence: KNOWN constants < the module fact's own < RULE constants <
   *  keys the override sets. */
  | { readonly kind: "constants"; readonly module: string; readonly constants: NativeConstants }
  | { readonly kind: "sync"; readonly module: string; readonly method: string; readonly value: unknown }
  | { readonly kind: "promise"; readonly module: string; readonly method: string; readonly value: unknown }
  /** A global the native side defines before any JS runs. */
  | { readonly kind: "global"; readonly name: string; readonly at: "startup"; readonly value: HostValue }
  | InstallerFact;

/** One evidence rule of the catalog. `derive` is a pure function of the
 *  bundle text: it must not read process state or Node's globalThis. */
export interface FactRule {
  /** Issue / review tag, unique in the catalog. */
  readonly id: string;
  /** One sentence: why a device has these facts. */
  readonly why: string;
  readonly derive: (source: string) => Iterable<HostFact>;
  /** Mandatory; tests/gate/harness/boot-host-catalog.test.ts runs each. */
  readonly examples: readonly { readonly bundle: string; readonly expect: readonly HostFact[] | "none" }[];
}
