// src/deps/version-evidence.ts -- framework versions read straight out of the
// bundle's own constants (stronger than any signature-DB nearest match):
//   * react-native: `Libraries/Core/ReactNativeVersion.js`'s
//     `exports.version = {major, minor, patch, prerelease}` module;
//   * react: the `version` string constant of the `react` package module
//     (`exports.version = "19.2.0"`).
// Pure functions over decoded instructions / string sets so they unit-test
// without a bundle; `detectVersionEvidence` glues them to a parsed module.
import { decodeFunction } from "../disasm/decode.ts";
import type { Instruction } from "../disasm/decode.ts";
import { objectBufferValues, objectKeysTolerant } from "../emit/literals.ts";
import type { HbcModule } from "../parse/types.ts";
import { expoSdkForExactReact, expoSdkReactNative } from "../export/expo-compat.ts";
import { reactFitsRn, rnForExactReact } from "../export/rn-compat.ts";

export interface VersionEvidence {
  /** `major.minor.patch` (plus `-prerelease`-less) from the RN version module. */
  readonly reactNative?: string;
  readonly react?: string;
  /** The bundle uses react-navigation's static-config API (`createStaticNavigation`
   *  / `createComponentForStaticNavigation`), which exists only in 7.x. */
  readonly reactNavigation7?: true;
  /** The bundle carries expo-modules-core itself (its index exports, the
   *  `__expo_module_name__` marker, or the `ExpoModulesCore` native module): the
   *  only real evidence that Expo packages are installed. A bare `expo.modules.X`
   *  / `NativeModules.ExponentConstants` read is a feature probe (vector-icons,
   *  react-navigation, reanimated all do it) and proves nothing. */
  readonly expoRuntime?: true;
}

/** expo-modules-core is in the bundle iff some module's string constants carry its
 *  own fingerprint: the `__expo_module_name__` class marker, the
 *  `ExpoModulesCore` TurboModule name, or its index's export names. */
export function expoRuntimeFromStrings(stringSets: Iterable<readonly string[]>): boolean {
  for (const strings of stringSets) {
    if (strings.includes("__expo_module_name__") || strings.includes("ExpoModulesCore")) return true;
    if (strings.includes("requireNativeViewManager") && strings.includes("CodedError") && strings.includes("SharedObject")) return true;
  }
  return false;
}

/** `react-native`'s own `package.json` (RN <= 0.7x bundles it: `{name, version,
 *  description, ...}` as one object literal). The `version` string is the exact RN
 *  version, readable even when the ReactNativeVersion module was tree-shaken out
 *  (RN 0.73 production bundles). Pure over the literal's decoded key/value pairs. */
export function rnVersionFromPackageJsonLiteral(entries: ReadonlyMap<string, string>): string | null {
  if (entries.get("name") !== "react-native") return null;
  const v = entries.get("version");
  if (v === undefined || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) return null;
  if (!entries.has("description") && !entries.has("repository")) return null;
  return v;
}

/** The app's own `package.json` (bundled when the app requires it): its
 *  `dependencies` literal pins react-native, almost always exactly. Only an
 *  exact semver counts, and only beside a `react` key (a dependencies map,
 *  not some other object that happens to have a react-native key). */
export function rnVersionFromAppDependencies(entries: ReadonlyMap<string, string>): string | null {
  if (!entries.has("react")) return null;
  const v = entries.get("react-native");
  return v !== undefined && /^\d+\.\d+\.\d+$/.test(v) ? v : null;
}

export interface InstructionLike {
  readonly name: string;
  readonly operands: readonly { readonly value: number }[];
}

const VERSION_KEYS = new Set(["major", "minor", "patch"]);

/** Linear register scan over one function: numeric constants loaded into a
 *  register and then stored under the property names major/minor/patch.
 *  Returns "M.m.p" only when all three were found. */
export function rnVersionFromInstructions(insns: readonly InstructionLike[], stringOf: (id: number) => string | null): string | null {
  const regs = new Map<number, number>();
  const found = new Map<string, number>();
  for (const insn of insns) {
    const n = insn.name;
    const o = insn.operands;
    if (n === "LoadConstZero" && o[0] !== undefined) {
      regs.set(o[0].value, 0);
      continue;
    }
    if ((n === "LoadConstUInt8" || n === "LoadConstInt" || n === "LoadConstDouble") && o[0] !== undefined && o[1] !== undefined) {
      regs.set(o[0].value, o[1].value);
      continue;
    }
    if ((n.startsWith("PutById") || n.startsWith("PutNewOwnById")) && o.length >= 3) {
      const name = stringOf(o[o.length - 1]!.value);
      const v = regs.get(o[1]!.value);
      if (name !== null && VERSION_KEYS.has(name) && v !== undefined && !found.has(name)) found.set(name, v);
      continue;
    }
    if (n.startsWith("Put") || n.startsWith("Store") || n === "Ret" || n.startsWith("J")) continue;
    if (o[0] !== undefined) regs.delete(o[0].value); // any other instruction may overwrite its dest register
  }
  if (!found.has("major") || !found.has("minor") || !found.has("patch")) return null;
  return `${found.get("major")}.${found.get("minor")}.${found.get("patch")}`;
}

const SEMVER = /^\d+\.\d+\.\d+$/;
// Markers only the `react` package module itself carries together.
const REACT_MARKERS = ["cloneElement", "createElement", "Fragment", "StrictMode", "Suspense", "$$typeof"];

/** The `react` package's version constant: a bare semver string inside a
 *  module that also holds the react element API's names. Null when absent. */
export function reactVersionFromStrings(stringSets: Iterable<readonly string[]>): string | null {
  for (const strings of stringSets) {
    const ver = strings.find((s) => SEMVER.test(s) && Number(s.split(".")[0]) >= 15);
    if (ver === undefined) continue;
    if (REACT_MARKERS.every((m) => strings.includes(m))) return ver;
  }
  return null;
}

/** Older RN builds (<= 0.72 shape) emit `{major: 0, minor: 72, patch: 17, ...}`
 *  as one `NewObjectWithBuffer*`: keys and numeric values live in the literal
 *  buffers, not in register loads. */
type Lit = { readonly kind: string; readonly value?: number; readonly stringId?: number } | null;
function* objectLiterals(mod: HbcModule, insns: readonly Instruction[]): Generator<{ keys: readonly string[]; vals: readonly Lit[] }> {
  for (const insn of insns) {
    if (!insn.name.startsWith("NewObjectWithBuffer")) continue;
    const o = insn.operands;
    let keys: readonly string[] | null | undefined;
    let vals: readonly ({ readonly kind: string; readonly value?: number } | null)[] | null | undefined;
    try {
      if (mod.header.version < 97 && o.length === 5) {
        const count = o[2]!.value;
        keys = objectKeysTolerant(mod, o[3]!.value, count);
        vals = objectBufferValues(mod, o[4]!.value, count) as typeof vals;
      } else if (mod.header.version >= 97 && (o.length === 3 || o.length === 4)) {
        const shape = mod.shapes[o[o.length - 2]!.value];
        if (shape === undefined) continue;
        keys = objectKeysTolerant(mod, shape.keyBufferOffset, shape.numProps);
        vals = objectBufferValues(mod, o[o.length - 1]!.value, shape.numProps) as typeof vals;
      }
    } catch {
      continue;
    }
    if (!keys || !vals) continue;
    yield { keys, vals };
  }
}

function rnVersionFromObjectBuffer(mod: HbcModule, insns: readonly Instruction[]): string | null {
  for (const { keys, vals } of objectLiterals(mod, insns)) {
    const got = new Map<string, number>();
    keys.forEach((k, i) => {
      const v = vals[i];
      if (VERSION_KEYS.has(k) && v && (v.kind === "integer" || v.kind === "number") && typeof v.value === "number") got.set(k, v.value);
    });
    if (got.size === 3) return `${got.get("major")}.${got.get("minor")}.${got.get("patch")}`;
  }
  return null;
}

function rnVersionFromPackageJson(mod: HbcModule, insns: readonly Instruction[]): string | null {
  for (const { keys, vals } of objectLiterals(mod, insns)) {
    const pkgJson = keys.includes("name") && keys.includes("version");
    const deps = keys.includes("react-native") && keys.includes("react");
    if (!pkgJson && !deps) continue;
    const entries = new Map<string, string>();
    keys.forEach((k, i) => {
      const v = vals[i];
      if (v && v.kind === "string" && typeof v.stringId === "number") {
        try {
          entries.set(k, mod.strings.get(v.stringId));
        } catch {
          /* unreadable string id: skip the member */
        }
      } else if (v) entries.set(k, "");
    });
    const found = (pkgJson ? rnVersionFromPackageJsonLiteral(entries) : null) ?? (deps ? rnVersionFromAppDependencies(entries) : null);
    if (found !== null) return found;
  }
  return null;
}

export function detectVersionEvidence(mod: HbcModule, modules: readonly { readonly stringConstants: readonly string[]; readonly functionIndices: readonly number[] }[]): VersionEvidence {
  const out: { reactNative?: string; react?: string; reactNavigation7?: true; expoRuntime?: true } = {};
  if (expoRuntimeFromStrings(modules.map((m) => m.stringConstants))) out.expoRuntime = true;
  if (modules.some((m) => m.stringConstants.includes("createComponentForStaticNavigation") || m.stringConstants.includes("createStaticNavigation"))) out.reactNavigation7 = true;
  const react = reactVersionFromStrings(modules.map((m) => m.stringConstants));
  if (react !== null) out.react = react;
  const stringOf = (id: number): string | null => {
    try {
      return mod.strings.get(id);
    } catch {
      return null;
    }
  };
  for (const m of modules) {
    const s = m.stringConstants;
    if (!(s.includes("major") && s.includes("minor") && s.includes("patch") && s.includes("prerelease"))) continue;
    for (const fi of m.functionIndices) {
      let insns: readonly Instruction[];
      try {
        insns = decodeFunction(mod, fi).instructions as readonly Instruction[];
      } catch {
        continue;
      }
      const v = rnVersionFromInstructions(insns, stringOf) ?? rnVersionFromObjectBuffer(mod, insns);
      if (v !== null) {
        out.reactNative = v;
        return out;
      }
    }
  }
  for (const m of modules) {
    if (!m.stringConstants.includes("react-native") || !m.stringConstants.includes("version")) continue;
    for (const fi of m.functionIndices) {
      let insns: readonly Instruction[];
      try {
        insns = decodeFunction(mod, fi).instructions as readonly Instruction[];
      } catch {
        continue;
      }
      const v = rnVersionFromPackageJson(mod, insns);
      if (v !== null) {
        out.reactNative = v;
        return out;
      }
    }
  }
  return out;
}


export type ReactNativeVersionSource = "bundle-string" | "expo-sdk-react" | "signature-match" | "react-peer";

/** The report's RN version, strongest evidence first (rnver-1130):
 *  1. the bundle's own RN version constants (exact);
 *  2. an Expo bundle whose exact react version is pinned by exactly one Expo
 *     SDK: that SDK's react-native (production bundles drop the
 *     ReactNativeVersion module, and Expo enforces its SDK's pins);
 *  3. the signature-DB nearest match, when its RN line's react peer admits
 *     the bundle's react (or the react version is unknown);
 *  4. otherwise the RN line the exact react version implies (`rnForExactReact`)
 *     -- a sparse DB's nearest version that cannot even install beside the
 *     bundle's react is not evidence;
 *  5. the contradicted signature match as a last resort. */
export function pickReactNativeVersion(evidence: Pick<VersionEvidence, "reactNative" | "react" | "expoRuntime">, signatureRn: string | null): { readonly version: string | null; readonly source: ReactNativeVersionSource | null } {
  if (evidence.reactNative !== undefined) return { version: evidence.reactNative, source: "bundle-string" };
  const react = evidence.react;
  if (react !== undefined && evidence.expoRuntime === true) {
    const sdk = expoSdkForExactReact(react);
    const rn = sdk === null ? null : expoSdkReactNative(sdk);
    if (rn !== null && /^\d+\.\d+\.\d+$/.test(rn)) return { version: rn, source: "expo-sdk-react" };
  }
  if (signatureRn !== null && (react === undefined || reactFitsRn(react, signatureRn))) return { version: signatureRn, source: "signature-match" };
  const fromReact = react === undefined ? null : rnForExactReact(react);
  if (fromReact !== null) return { version: fromReact.version, source: "react-peer" };
  return signatureRn !== null ? { version: signatureRn, source: "signature-match" } : { version: null, source: null };
}
