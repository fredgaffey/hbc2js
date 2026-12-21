/** The boot host's fact vocabulary (design boothost-C §1, landing plan BH1):
 *  everything the stub host knows about a device's native side, as a closed,
 *  JSON-serialisable union. KNOWN facts (catalog.ts) hold unconditionally;
 *  RULES derive more from the original bundle's text. fold.ts folds both,
 *  plus the per-app override (data, never code), into a NativeManifest. */

export type NativeConstants = Readonly<Record<string, unknown>>;

/** A value the host stands in (boot-host/index.ts hostPrelude, `hostValue`):
 *  a recording host object, or a plain value (a fresh JSON copy).
 *  - "jsi": a callable JSI host value, whose methods return further callable
 *    host values (a startup global: reanimated 2's module proxy);
 *  - "jsiObject": a JSI host object (an installer's proxy: Nitro, worklets);
 *  - "emptyFn": a natively installed function on a fresh install: its call
 *    returns undefined, as an empty store's getter does (#37617);
 *  - "expo": expo-modules-core's JSI `globalThis.expo` namespace. */
export type HostValue =
  | { readonly stub: "jsi" | "jsiObject" | "emptyFn" | "expo" }
  | { readonly json: unknown };

/** Deterministic prelude D4: a sync / promise table value that the host
 *  answers from the seeded native-random stream (stream 2), not as JSON.
 *  "base64": n bytes as base64 (arg 0 = n); "fill": fills the typed array
 *  (arg 0) in place and returns it; "uuid": a v4 UUID string; "bytes-cb":
 *  calls arg 1 (err, base64 of arg 0 bytes), react-native-randombytes. */
export type RandomShape = "base64" | "fill" | "uuid" | "bytes-cb";
export interface RandomValue { readonly __hbcRandom: RandomShape }

export interface InstallerFact {
  readonly kind: "installer";
  /** A RegExp source tested against the called stub's dotted name
   *  ("nativeModule.X", "turboModule.X", "expo.modules.X"); "" matches any
   *  stub (the generic `install()`: any stub's install() defines every name).
   *  Its first capture group, if any, is `{lib}` below. */
  readonly module: string;
  readonly method: string;
  /** Defined at the call, in order, each only if still undefined. A name may
   *  contain `{lib}`: the module match's first group, first letter lowercased
   *  (installTurboModule: `__{lib}ModuleProxy`); no group, no install. */
  readonly installs: readonly { readonly name: string; readonly value: HostValue }[];
  /** "true": the call returns true on a bridge (non-JSI) stub (JSI
   *  installers report success so: MMKV, quick-sqlite). "void": the call
   *  returns what any stub method does (a JSI stub's child host object, else
   *  undefined), and vetoes another matching installer's "true" (Nitro's
   *  install() is void). Installers apply in plan order (KNOWN first). */
  readonly returns: "true" | "void";
}

export type KnownFact =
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
  /** A library's native installer every device has (installTurboModule,
   *  Expo installModules, Nitro install, the generic install() result). */
  | InstallerFact;

/** Facts a RULE may emit (derived from the bundle text). `absent`, `sync` and
 *  `promise` are KNOWN-only: the fold reads them from the catalog's known
 *  list, so a rule emitting one is a type error (and a HostRuleError at run
 *  time for casts / JS). A `global` must be `{stub:"jsi"}` or a string
 *  `{json}` (the legacy NativeManifest view, jsiGlobals / jsiValues, can
 *  carry no other); other values are rejected. */
export type RuleFact =
  | Extract<KnownFact, { kind: "module" | "constants" }>
  /** A global the native side defines before any JS runs. */
  | { readonly kind: "global"; readonly name: string; readonly at: "startup"; readonly value: HostValue }
  | InstallerFact;

/** Any fact (known or rule). */
export type HostFact = KnownFact | RuleFact;

/** One evidence rule of the catalog. `derive` is a pure function of the
 *  bundle text: it must not read process state or Node's globalThis. */
export interface FactRule {
  /** Issue / review tag, unique in the catalog. */
  readonly id: string;
  /** One sentence: why a device has these facts. */
  readonly why: string;
  readonly derive: (source: string) => Iterable<RuleFact>;
  /** Mandatory; tests/gate/harness/boot-host-catalog.test.ts runs each. */
  readonly examples: readonly { readonly bundle: string; readonly expect: readonly RuleFact[] | "none" }[];
}

/** What the stub host is for one comparison (landing plan BH2): the fold of
 *  the catalog + override, and the only input the prelude takes from the
 *  native side. Both sides of a comparison get the same plan. */
export interface HostPlan {
  readonly schema: "boot-host/1";
  /** true = the open host (every name is a present module): today's
   *  `natives === null`. */
  readonly open: boolean;
  /** Present modules -> constants, keys sorted (NativeManifest.present). */
  readonly modules: Readonly<Record<string, NativeConstants>>;
  /** Device answers, module -> method -> value, from the catalog's KNOWN
   *  `sync` / `promise` facts (in KNOWN order). */
  readonly sync: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly promise: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Globals the native side defines before any JS runs, in fact order. */
  readonly startup: readonly { readonly name: string; readonly value: HostValue }[];
  readonly installers: readonly InstallerFact[];
  /** Crawler T17: crawl mode. Present (even `{}`): hostPrelude appends the
   *  crawl fragments (boot-host/prelude/), which record `ui.op`; absent: the
   *  prelude bytes are B1/B2's, unchanged. */
  readonly crawl?: CrawlHostPlan;
}

/** What crawl mode takes from the native side. `viewConfigs`: Paper view
 *  configs by view name (`NativeProps`, `bubblingEventTypes`, ...), answered
 *  by getViewManagerConfig / getConstantsForViewManager; a name it lacks gets
 *  the stub's minimal config. T16's `viewConfig` catalog facts fill it. */
export interface CrawlHostPlan {
  readonly viewConfigs?: Readonly<Record<string, unknown>>;
  /** Crawler T18: the episode to run (read in the VM as `__hbcCrawl`); absent: no events. */
  readonly episode?: CrawlEpisode;
  /** Crawler T20: function coverage of a spliced original (`functions` = the splicer's map length);
   *  the VM defines `__hbcCov` and dumps one `crawl.cov` record per run. Absent: no counter. */
  readonly coverage?: { readonly functions: number };
}

/** Crawler T18 (spec-ui-crawler §5.1): one VM run's input. `actions` is the
 *  prefix, replayed in order; then up to `chain` (default 0) actions are
 *  picked in-VM, seeded by `seed` (default 7); every action is followed by a
 *  drain to now + `settleMs` (default 2000) virtual ms. */
export interface CrawlEpisode {
  readonly actions: readonly CrawlAction[];
  readonly chain?: number;
  readonly seed?: number;
  readonly settleMs?: number;
}

/** A tap / long-press / type / toggle / scroll-to-end / back (ui-crawl/1's
 *  ACTION_KINDS). `sel` (shared/selector.js; required except for back) is
 *  resolved against the committed tree at the action's time. `text` (type
 *  only) overrides shared/text-values.js's fixed value. */
export interface CrawlAction {
  readonly kind: "tap" | "long-press" | "type" | "toggle" | "scroll-to-end" | "back";
  readonly sel?: { readonly path: readonly (readonly [string, number])[]; readonly testID?: string; readonly role?: string; readonly kind: string };
  readonly text?: string;
}
