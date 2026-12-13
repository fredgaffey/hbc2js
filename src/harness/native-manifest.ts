/** Spec 31 §4.2 / spec 33 L4: the stub host's native-module presence
 *  manifest. Which native modules (legacy `NativeModules`, TurboModules,
 *  Expo modules) exist, with which constants. A module not in `present` is
 *  absent: `nativeModuleProxy.X` is undefined, `__turboModuleProxy("X")` is
 *  null, `expo.modules.X` is undefined, exactly as on a device where it is
 *  not linked. One manifest is derived from the ORIGINAL bundle and handed
 *  to both sides of a comparison, so a stub gap shows up on both.
 *
 *  Derivation rule (first match wins):
 *   1. Per-app override (`boot-native.json` next to the original):
 *      `absent` names are absent, `present` names (object of constants, or
 *      `true`) are present.
 *   2. RN core (Android, new architecture): the curated lists below.
 *   3. Bundle evidence of a *required* module: `getEnforcing('X')`, or an
 *      Expo `requireNativeModule('X')` that is not inside a `try` (a
 *      missing one would crash the app at startup, so a booting app has it),
 *      or a lookup immediately called as a JSI installer
 *      (\`get('ExpoModulesCore')?.installModules()\`), or the last
 *      alternative of a lookup chain \`get(A) || get(B) || get(C)\` (the
 *      library's canonical module; the earlier ones are probes).
 *      Also a module whose absent fallback is a throwing `new Proxy`
 *      (`NativeModules.X ? NativeModules.X : new Proxy(...)`, the
 *      library template's linking error), or one bound to a variable and
 *      dereferenced with no guard anywhere in its factory, or whose factory
 *      throws when it is missing, or named in a library's
 *      "NativeModule.X is null. To fix this issue" error.
 *   4. Bundle evidence of a library's *own* native spec: a lookup call
 *      (`get` / `requireOptionalNativeModule` / `requireNativeModule`) that
 *      is the last expression of its Metro factory, i.e. a codegen-style
 *      `Native<X>` module whose whole job is to export that one module. A
 *      library ships its spec module with its native code.
 *   5. Anything else (earlier alternatives in `A || B`, `try { ... }`,
 *      `null != get(...)`, `NativeModules.X &&`) is absent. */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type NativeConstants = Readonly<Record<string, unknown>>;

export interface NativeManifest {
  readonly schema: "boot-native/1";
  /** Present modules and their constants (`getConstants()` result, and
   *  readable as properties, as RN's legacy bridge and Expo modules expose
   *  them). */
  readonly present: Readonly<Record<string, NativeConstants>>;
  /** JSI globals (`global.__<x>ModuleProxy`) the native side installs
   *  before any JS runs and the bundle reads without installing them itself
   *  (reanimated 2.0-2.2, corpus a08); the stub host stands in a recording
   *  host object for each. Absent when there are none. */
  readonly jsiGlobals?: readonly string[];
  /** JSI globals a bridge module's `install()` defines (#37612, MMKV-style
   *  storage: `install()` returns true and the library then calls
   *  `global.getStringMMKV(...)`). The stub host defines each as a recording
   *  function on the first `install()` call. See `installGlobalEvidence`. */
  readonly installGlobals?: readonly string[];
  /** JSI globals with a value the native side defines and the bundle checks
   *  against its own JS (reanimated 3's `_REANIMATED_VERSION_CPP` must equal
   *  its `jsVersion` module, corpus a15). See `jsiValueEvidence`. */
  readonly jsiValues?: Readonly<Record<string, string>>;
}

/** The per-app override file, looked for next to the original bundle. */
export const NATIVE_OVERRIDE_FILE = "boot-native.json";

const DIMS = { width: 1080, height: 2340, scale: 2.75, fontScale: 1, densityDpi: 440 };

/** RN core native modules an Android release app links (CoreModulesPackage,
 *  MainReactPackage, the C++ TurboModules), with fixed, app-independent
 *  constants where RN reads them at module-eval or render time. */
export const RN_CORE_PRESENT: Readonly<Record<string, NativeConstants>> = {
  PlatformConstants: { isTesting: false, isDisableAnimations: false, reactNativeVersion: { major: 0, minor: 0, patch: 0, prerelease: null }, Version: 34, Release: "14", Serial: "unknown", Fingerprint: "stub", Model: "stub", Manufacturer: "stub", Brand: "stub", ServerHost: "", uiMode: "normal" },
  DeviceInfo: { Dimensions: { window: DIMS, screen: DIMS, windowPhysicalPixels: DIMS, screenPhysicalPixels: DIMS } },
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true, localeIdentifier: "en_US" },
  StatusBarManager: { HEIGHT: 24, DEFAULT_BACKGROUND_COLOR: 0 },
  SourceCode: { scriptURL: "" },
  UIManager: {}, ExceptionsManager: {}, Timing: {}, AppState: { initialAppState: "active" }, Appearance: {},
  DeviceEventManager: {}, NativeAnimatedModule: {}, NativeAnimatedTurboModule: {}, ImageLoader: {}, Networking: {},
  WebSocketModule: {}, BlobModule: { BLOB_URI_SCHEME: "content", BLOB_URI_HOST: null }, FileReaderModule: {}, Clipboard: {},
  Vibration: {}, ToastAndroid: { SHORT: 0, LONG: 1, TOP: 48, BOTTOM: 80, CENTER: 17 }, AccessibilityInfo: {},
  DialogManagerAndroid: { buttonClicked: "buttonClicked", dismissed: "dismissed", buttonPositive: -1, buttonNegative: -2, buttonNeutral: -3 },
  PermissionsAndroid: {}, ShareModule: {}, IntentAndroid: {}, SoundManager: {}, HeadlessJsTaskSupport: {},
  FrameRateLogger: {}, DevSettings: {}, DevMenu: {}, SegmentFetcher: {},
  NativeReactNativeFeatureFlagsCxx: {}, NativeMicrotasksCxx: {}, NativeIdleCallbacksCxx: {}, NativeDOMCxx: {},
  NativePerformanceCxx: {}, NativeIntersectionObserverCxx: {}, NativeMutationObserverCxx: {},
};

/** RN core modules that exist only on iOS (or only in debug builds): absent
 *  on an Android release device, whatever the bundle's evidence says. */
export const RN_CORE_ABSENT: readonly string[] = [
  "ActionSheetManager", "PushNotificationManager", "KeyboardObserver", "ModalManager", "AccessibilityManager",
  "LinkingManager", "DevLoadingView", "RedBox", "LogBox", "BugReporting", "HMRClient",
];

/** Methods a device answers with a Promise, and the value it resolves to
 *  on a cold start (no deep link). A recording stub otherwise returns
 *  undefined, and module-eval code like `Linking.getInitialURL().then(…)`
 *  (Expensify) throws on both sides. Keyed by module, then method. */
export const PROMISE_METHODS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  IntentAndroid: { getInitialURL: null, canOpenURL: false, openURL: null },
  LinkingManager: { getInitialURL: null, canOpenURL: false, openURL: null },
};
/** The stub device's locale (en-US, UTC), as each localization module
 *  reports it: a device always has one, and libraries read it at module eval
 *  (\`Localization.locales.map(…)\`, corpus a21; \`language.replace(…)\`, a23). */
const EXPO_LOCALE = { languageTag: "en-US", languageCode: "en", regionCode: "US", languageRegionCode: "US", textDirection: "ltr", digitGroupingSeparator: ",", decimalSeparator: ".", measurementSystem: "us", currencyCode: "USD", currencySymbol: "$", languageCurrencyCode: "USD", languageCurrencySymbol: "$", temperatureUnit: "fahrenheit" };
const EXPO_CALENDAR = { calendar: "gregory", timeZone: "UTC", uses24hourClock: false, firstWeekday: 1 };
const RNL_LOCALE = { languageCode: "en", countryCode: "US", languageTag: "en-US", isRTL: false };
const RNL_NUMBERS = { decimalSeparator: ".", groupingSeparator: "," };
const RNL_CONSTANTS = { calendar: "gregorian", country: "US", currencies: ["USD"], locales: [RNL_LOCALE], numberFormatSettings: RNL_NUMBERS, temperatureUnit: "fahrenheit", timeZone: "UTC", uses24HourClock: false, usesMetricSystem: false, usesAutoDateAndTime: true, usesAutoTimeZone: true };

/** Synchronous methods a device answers with a value (the stub's default
 *  is a recording host function, which \`getLocales()[0]\` cannot index).
 *  Keyed by module, then method; the value is returned as a fresh copy. */
export const SYNC_METHODS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // RN core's PerformanceObserver (0.72-0.74) freezes
  // \`getSupportedPerformanceEntryTypes().map(…)\` at module eval (corpus
  // a21): raw entry types MARK, MEASURE, EVENT.
  NativePerformanceObserverCxx: { getSupportedPerformanceEntryTypes: [1, 2, 3] },
  ExpoLocalization: { getLocales: [EXPO_LOCALE], getCalendars: [EXPO_CALENDAR] },
  RNLocalize: { getLocales: [RNL_LOCALE], getCurrencies: ["USD"], getCountry: "US", getCalendar: "gregorian", getTimeZone: "UTC", getTemperatureUnit: "fahrenheit", getNumberFormatSettings: RNL_NUMBERS, uses24HourClock: false, usesMetricSystem: false, usesAutoDateAndTime: true, usesAutoTimeZone: true },
};

const APP_FILES = "file:///data/user/0/com.hbc2js.boot/files/";
/** Constants for well-known third-party modules once they are present. */
const KNOWN_CONSTANTS: Readonly<Record<string, NativeConstants>> = {
  ExpoLocalization: { currency: "USD", decimalSeparator: ".", digitGroupingSeparator: ",", isoCurrencyCodes: ["USD"], isMetric: false, isRTL: false, locale: "en-US", locales: ["en-US"], timezone: "UTC", region: "US" },
  RNLocalize: RNL_CONSTANTS,
  ReactLocalization: { language: "en_US" },
  // The app sandbox's directories, which Expo storage modules read as
  // constants and string-process at module eval or first use (expo-sqlite's
  // \`defaultDatabaseDirectory.replace(…)\`, corpus a21).
  ExpoSQLite: { defaultDatabaseDirectory: `${APP_FILES}SQLite` },
  ExponentFileSystem: { documentDirectory: APP_FILES, cacheDirectory: APP_FILES.replace(/files\/$/, "cache/"), bundleDirectory: "asset:///", bundledAssets: null },
  // expo-constants, bare workflow, no embedded manifest (the app.config is
  // only embedded by expo's build scripts; null is what a bare app reads).
  ExponentConstants: { executionEnvironment: "bare", appOwnership: null, isHeadless: false, statusBarHeight: 24, deviceName: "stub", systemFonts: [], sessionId: "00000000-0000-0000-0000-000000000000", manifest: null, platform: { android: {} } },
  // react-native-device-info's Android getConstants() (#37615): its sync
  // getters (getVersion, getBuildNumber, ...) read these and call string
  // methods on them at module eval; unserved they were function stubs.
  RNDeviceInfo: { appVersion: "1.0.0", buildNumber: "1", bundleId: "com.hbc2js.boot", appName: "app", systemName: "Android", systemVersion: "14", brand: "stub", model: "stub", deviceId: "stub", deviceType: "Handset", isTablet: false, isLowRamDevice: false, isDisplayZoomed: false },
};

/** The stand-in embedded app config (see deriveNativeManifest). */
export const EMBEDDED_MANIFEST = { name: "app", slug: "app", scheme: "hbc2jsboot", android: { package: "com.hbc2js.boot" } } as const;

function ovSetsManifest(ov: NativeOverride): boolean {
  const c = ov.present?.ExponentConstants;
  return typeof c === "object" && c !== null && "manifest" in c;
}

export interface NativeOverride {
  readonly present?: Readonly<Record<string, NativeConstants | true>>;
  readonly absent?: readonly string[];
}

const INSTALLER_WINDOW = 200;
const LOOKUP = /(getEnforcing|\.get|requireNativeModule\)?|requireOptionalNativeModule\)?)\(\s*["']([A-Z][\w$]*)["']\s*\)/g;

/** Rules 3 and 4 over a Metro bundle source (exported for tests). */
export function bundleEvidence(text: string): { required: Set<string>; spec: Set<string> } {
  const required = new Set<string>();
  const spec = new Set<string>();
  // A decompiled original (`.hbc` input) hoists the name into a register
  // first (\`L="RNCAsyncStorage",R=b.TurboModuleRegistry.get(L)\`); fold
  // that back into the literal call so the rules below see one shape.
  // Likewise an assignment in the argument: \`requireOptionalNativeModule)(O="ExpoUpdates")\`.
  const source = text
    .replace(HOISTED_NAME, (_m, _reg: string, name: string, call: string) => `${call}("${name}")`)
    .replace(ASSIGNED_ARG, (_m, call: string, name: string) => `${call}(${name})`)
    // …and the readable decompile's own hoisting statement
    // (\`r7 = "RNCAsyncStorage";\n r3 = r9.get(r7);\`).
    .replace(HOISTED_STMT, (_m, _reg: string, name: string, call: string) => `${call}("${name}")`)
    // …and a call through a register alias of the lookup function
    // (\`r3 = a2(a7[0]).requireNativeModule;\n r1 = r3("ExpoFontLoader");\`).
    // …and a call through a computed callee, which the readable decompile
    // writes as \`Reflect.apply(a2(a7[0]).requireNativeModule, r0,
    // ["ExpoLocalization"])\` (corpus a21).
    .replace(REFLECT_CALL, (_m, kind: string, name: string) => `.${kind}(${name})`)
    .replace(ALIASED_CALL, (m, _reg: string, kind: string, lhs: string, name: string) => `${m.slice(0, m.indexOf(";") + 1)} ${lhs} = ${kind}(${name})`)
    // …and a name hoisted statements before the call, its register serving
    // other uses first (Expo's \`export const ExpoFetchModule =
    // requireNativeModule("ExpoFetchModule")\`: \`let r3 = "ExpoFetchModule";
    // r5.defineProperty(r6, r3, obj); … requireNativeModule(r3)\`, corpus a19).
    .replace(REG_ARG_CALL, (m: string, call: string, reg: string, off: number, whole: string) => {
      const name = hoistedName(whole, off, reg);
      return name === null ? m : `${call}("${name}")`;
    })
    // …and a register named well before the call (#37616: nitro-modules'
    // \`r9 = "NitroModules";\n Object.defineProperty(obj, r9, …); … r5 =
    // r8.getEnforcing(r9);\`): the register's nearest earlier assignment,
    // when it is a string literal.
    .replace(REG_ENFORCING, (m: string, v: string, off: number, all: string) => {
      const before = all.slice(Math.max(0, off - REG_LOOKBACK), off);
      const e = v.replace(/\$/g, "\\$");
      const assigns = [...before.matchAll(new RegExp(`(?<![\\w$.])${e}\\s*=(?!=)\\s*([^;\\n]*)`, "g"))];
      const last = assigns[assigns.length - 1]?.[1]?.trim();
      const lit = last === undefined ? null : /^"([A-Z][\w$]*)"$/.exec(last);
      return lit === null ? m : `.getEnforcing("${lit[1]}")`;
    });
  // A legacy-bridge read (`NativeModules.X`, `(R=b.NativeModules).X`, or the
  // readable decompile's `NativeModules = a2(a7[0]).NativeModules; r1 =
  // NativeModules.X`) is a lookup too: as `.get("X")` the chain rules below
  // see an old library's `NativeModules.A || NativeModules.B || NativeModules.C`
  // (corpus a08, RN 0.66: async-storage 1.x has no TurboModuleRegistry arm,
  // so its tail RNCAsyncStorage was never found). Only the lookup scan reads
  // this view; the rules after it keep the source as written.
  // …also through a register holding NativeModules (`r1 = r1.NativeModules;
  // r1 = r1.ReanimatedModule;`, reanimated 2's NativeReanimated, corpus a08).
  const scan = source
    .replace(NM_REG_PROP, (_m, reg: string, nm: string, lhs: string, name: string) => `${reg} = ${nm}; ${lhs} = NativeModules.get("${name}");`)
    .replace(NM_PROP, (_m, nm: string, name: string) => `${nm}.get("${name}")`);
  LOOKUP.lastIndex = 0;
  let m: RegExpExecArray | null;
  {
  const source = scan;
  while ((m = LOOKUP.exec(source)) !== null) {
    const kind = m[1]!;
    const name = m[2]!;
    const before = source.slice(Math.max(0, m.index - 48), m.index);
    const after = source.slice(m.index + m[0].length, m.index + m[0].length + 24);
    const inTry = /try\s*\{\s*return[^;{}]*$/.test(before);
    if (kind === "getEnforcing" || (kind.startsWith("requireNativeModule") && !inTry)) required.add(name);
    // A JSI installer the library itself calls at startup
    // (\`get('ExpoModulesCore')?.installModules()\`): that library's own
    // native half, so present even inside a try.
    if (/^\s*\??\.\s*install\w*\(/.test(after)) required.add(name);
    // …the same installer decompiled: \`(u=…get("X"))==(t=null)?t:u.installModules()\`.
    if (/^\s*\)\s*==\s*\(?\s*(?:[\w$]+\s*=\s*)?null\s*\)?\s*\?\s*[\w$]+\s*:\s*[\w$]+\.install\w*\(/.test(source.slice(m.index + m[0].length, m.index + m[0].length + 80))) required.add(name);
    // …and the lookup stored in a local whose installer the next statements
    // call (\`R = b.NativeModules.ReanimatedModule; R?.installTurboModule();\`,
    // or null-guarded first; reanimated 3, corpus a15).
    const lhs = /(?<![\w$.])([\w$]+)\s*=\s*[\w$.()[\]]*$/.exec(before);
    if (lhs !== null && /^\s*[;,]/.test(after)) {
      const v = lhs[1]!.replace(/\$/g, "\\$");
      const next = source.slice(m.index + m[0].length, m.index + m[0].length + INSTALLER_WINDOW);
      if (new RegExp(`(?<![\\w$.])${v}\\s*\\??\\.\\s*install\\w*\\(`).test(next)) required.add(name);
    }
    // expo-modules-core in the bundle at all: its native half (the JSI
    // installer of \`globalThis.expo\`) is autolinked with it, and every
    // Expo module is reached only through it.
    if (name === "ExpoModulesCore") required.add(name);
    // The last alternative of a lookup chain (\`get(A) || get(B) || get(C)\`):
    // a library's final fallback is its canonical module, the one its
    // autolinked native half registers (async-storage throws when the
    // whole chain is null).
    // Decompiled, the tail is an assignment in parentheses: \`R||(R=b.T.get("X")),M=R\`.
    // (Not when the chain goes on: \`…get("B")),R||(R=…get("C"))\`.)
    if (/\|\|\s*(?:\(\s*[\w$]+\s*=\s*)?[\w$.()]*$/.test(before) && /^\s*[;:,)}]/.test(after) && !/^\s*\)\s*,\s*[\w$]+\s*\|\|/.test(after)) required.add(name);
    // The readable decompile writes the chain as labelled blocks, each
    // alternative skipped once a previous one was found:
    // \`L2: { if (r3) { break L2; } r9 = …; r3 = r9.get("X"); break L2; }\`;
    // the tail is the block not followed by another such block (nor by an
    // `r1 = r1 || …` continuation of the chain).
    const wideBefore = source.slice(Math.max(0, m.index - 200), m.index);
    const wideAfter = source.slice(m.index + m[0].length, m.index + m[0].length + 160);
    if (/if\s*\(\s*[\w$]+\s*\)\s*\{\s*break\s+L\d+;\s*\}\s*(?:[\w$]+\s*=\s*[\w$.]+;\s*)*[\w$]+\s*=\s*[\w$.()[\]]*$/.test(wideBefore) && /^\s*;\s*break\s+L\d+;\s*\}/.test(wideAfter) && !/^\s*;\s*break\s+L\d+;\s*\}\s*L\d+:\s*\{\s*if\s*\(/.test(wideAfter) && !/^\s*;\s*break\s+L\d+;\s*\}\s*([\w$]+)\s*=\s*\1\s*\|\|/.test(wideAfter)) required.add(name);
    // Last expression of the factory: `...('X')},<id>,[` (Metro), or the
    // `...('X')}` end of a factory body without Metro's trailer.
    // Decompiled, the factory ends \`…("X");return _.default=p,c},551,[269]\`.
    const tail = source.slice(m.index + m[0].length, m.index + m[0].length + 80);
    // Readable decompile (\`let v = requireOptionalNativeModule("X");\n
    // list["default"] = v;\n return r0;\n }\`): exported, then the factory ends.
    if (!inTry && /^\s*;\s*(?:break\s+L\d+\s*;\s*\}\s*)?[\w$.]+(?:\["default"\]|\.default)\s*=\s*[\w$]+\s*;\s*return\b[^;{}()]*;?\s*\}/.test(tail) && !/(?:\|\||&&|\?\?|!=|==)\s*[^,;=]*$/.test(before)) spec.add(name);
    // …or exported as a live binding (TS/Babel `export default
    // TurboModuleRegistry.get("X")`): stored into the variable a `default`
    // getter returns, then the factory ends (`let v = T.get("X");\n _e1130_0
    // = v;\n return r0;\n }` with `get: function get() { return _e1130_0; }`;
    // react-native-blob-util's spec, corpus a09: its fs module reads
    // `getConstants()` at module eval).
    const live = /^\s*;\s*([\w$]+)\s*=\s*[\w$]+\s*;\s*return\b[^;{}()]*;?\s*\}/.exec(tail);
    if (!inTry && live !== null && !/(?:\|\||&&|\?\?|!=|==)\s*[^,;=]*$/.test(before)) {
      const e = live[1]!.replace(/\$/g, "\\$");
      // …or a webpack factory's getter declared as a named function and
      // passed by register (\`function _fn6551() { return _e2980_2; }\` …
      // \`{get: r3, …}\`, Re.Pack's NativeScriptManager, corpus a02).
      if (new RegExp(`(?:get:\\s*function[\\w$\\s]*|function\\s+[\\w$]+\\s*)\\(\\)\\s*\\{[^{}]*?return\\s+${e}\\s*;\\s*\\}`).test(source.slice(Math.max(0, m.index - 3000), m.index))) spec.add(name);
    }
    if (!inTry && /^\s*;\s*return\b[^;{}()]*\}\s*,\s*-?\d+\s*,\s*\[/.test(tail) && !/(?:\|\||&&|\?\?|!=|==)\s*[^,;=]*$/.test(before)) spec.add(name);
    if (!inTry && /^\s*\}\s*(?:,\s*\d+\s*,\s*\[|\)|$)/.test(after) && !/(?:\|\||&&|\?\?|!=|==)\s*[^,;=]*$/.test(before)) spec.add(name);
  }
  }
  // A library's module config naming its own native module (Invertase's
  // NativeModule base class: Notifee, react-native-firebase): the
  // `nativeModuleName` it later reads as `NativeModules[config.nativeModuleName]`
  // and throws without ("Notifee native module not found.", corpus a06). The
  // library ships that module with its native half.
  NATIVE_MODULE_NAME.lastIndex = 0;
  while ((m = NATIVE_MODULE_NAME.exec(source)) !== null) required.add((m[1] ?? m[3])!);
  // A library that falls back to a throwing Proxy when its module is
  // missing (create-react-native-library's LINKING_ERROR template:
  // `NativeModules.X ? NativeModules.X : new Proxy({}, {get(){throw …}})`)
  // cannot work without it; a shipping app links it.
  LINKED_OR_THROW.lastIndex = 0;
  while ((m = LINKED_OR_THROW.exec(source)) !== null) required.add(m[1]!);
  // The library's own "NativeModule.X is null. To fix this issue…" message
  // (netinfo, device-info, async-storage…): it throws without X.
  IS_NULL_MSG.lastIndex = 0;
  while ((m = IS_NULL_MSG.exec(source)) !== null) required.add(m[1]!);
  // A legacy-bridge bind whose missing-module fallback names the linking
  // step ("Did you run 'react-native link'?", a localization library, corpus
  // a23): the library only logs, then reads the module at module eval anyway.
  LINK_HINT.lastIndex = 0;
  while ((m = LINK_HINT.exec(source)) !== null) required.add(m[1]!);
  // An app's own module bound once and dereferenced with no guard anywhere
  // in its factory (`n=r(d[2]).NativeModules.BootSplash; … n.logoSizeRatio`
  // at module-eval time): without it the factory throws on a device too.
  UNGUARDED_BIND.lastIndex = 0;
  const metro = source.includes("__d(");
  while ((m = UNGUARDED_BIND.exec(source)) !== null) {
    const v = m[1]!;
    const end = source.indexOf("__d(", m.index);
    const e = v.replace(/\$/g, "\\$");
    // Not a Metro bundle (no `__d(` trailers: webpack, #37620): the readable
    // decompile reuses register names across factories, so the bind's scope
    // ends at the register's next plain assignment (capped), not the file's end.
    let body = source.slice(m.index + m[0].length, end >= 0 ? end : metro ? undefined : m.index + m[0].length + UNGUARDED_WINDOW);
    if (!metro) {
      const re = new RegExp(`(?<![\\w$.])${e}\\s*=(?!=)`).exec(body);
      if (re !== null) body = body.slice(0, re.index);
    }
    const deref = new RegExp(`(?<![\\w$.])${e}\\.[A-Za-z_$]`).test(body);
    const guard = new RegExp(`(?<![\\w$.])${e}\\s*(?:\\?|&&|\\|\\||[!=]=)|(?:!|[!=]=\\s*|&&\\s*|\\?\\s*|if\\s*\\(\\s*)${e}(?![\\w$])`).test(body);
    // …or guarded only to throw when it is missing (`!t&&(…)throw new
    // Error("… is null")`, react-native-device-info).
    const throwsIfMissing = new RegExp(`!\\s*${e}(?![\\w$])[^;]{0,300}?\\bthrow\\b`).test(body);
    // …or loosely compared to null and throwing in that branch (#37621,
    // react-native-quick-sqlite: \`if (r8 == r7) { … throw r12; }\`).
    const nullThrows = (): boolean => guard && new RegExp(`(?:(?<![\\w$.])${e}\\s*==\\s*[\\w$]+|\\bnull\\s*==\\s*${e}(?![\\w$]))\\s*\\)\\s*(?:\\{[^{}]{0,600}?)?\\bthrow\\b`).test(body);
    if ((deref && !guard) || throwsIfMissing || nullThrows()) required.add(m[2]!);
  }
  return { required, spec };
}
const ASSIGNED_ARG = /(\b(?:getEnforcing|get|requireNativeModule\)?|requireOptionalNativeModule\)?))\(\s*[\w$]+\s*=\s*("[A-Z][\w$]*")\s*\)/g;
const HOISTED_STMT = /(?<![\w$.])([\w$]+)\s*=\s*"([A-Z][\w$]*)"\s*;\s*([\w$]+\s*=\s*[\w$.()[\]]*\.(?:getEnforcing|get))\(\s*\1\s*\)/g;
const REFLECT_CALL = /\bReflect\.apply\(\s*[\w$.()[\]]*?\.(getEnforcing|get|requireNativeModule|requireOptionalNativeModule)\s*,\s*[\w$]+\s*,\s*\[\s*("[A-Z][\w$]*")\s*\]\s*\)/g;
const ALIASED_CALL = /(?<![\w$.])([\w$]+)\s*=\s*[\w$.()[\]]*\.(requireNativeModule|requireOptionalNativeModule|getEnforcing)\s*;\s*([\w$]+)\s*=\s*\1\(\s*("[A-Z][\w$]*")\s*\)/g;
const HOISTED_NAME = /(?<![\w$.])([\w$]+)="([A-Z][\w$]*)",([\w$]+=[\w$.()[\]]*\.(?:getEnforcing|get))\(\1\)/g;
const REG_ENFORCING = /\.getEnforcing\(\s*([\w$]+)\s*\)/g;
const REG_LOOKBACK = 4000;
const UNGUARDED_WINDOW = 3000;
const UNGUARDED_BIND = /(?<![\w$.])([\w$]+)\s*=\s*[\w$.()[\]]*\.NativeModules\.([A-Z][\w$]*)\s*[;,]/g;
const NM_REG_PROP = /(?<![\w$.])([\w$]+)\s*=\s*([\w$.()[\]]*\.NativeModules)\s*;\s*([\w$]+)\s*=\s*\1\.([A-Z][\w$]*)\s*;/g;
const NM_PROP = /((?:\.|(?<![\w$.]))NativeModules\)?)\.([A-Z][\w$]*)(?![\w$(])(?!\s*=[^=])/g;
const NATIVE_MODULE_NAME = /\bnativeModuleName\s*[:=]\s*(?:[\w$]+\s*=\s*)?"([A-Z][\w$]*)"|(?<![\w$.])([\w$]+)\s*=\s*"([A-Z][\w$]*)"\s*[;,]\s*[\w$]+\.nativeModuleName\s*=\s*\2(?![\w$])/g;
const LINK_HINT = /NativeModules\)?\.([A-Z][\w$]*)(?![\w$(])(?:(?!NativeModules\)?\.)[\s\S]){0,400}?(?:react-native link|pod install|rebuild the app|is not linked|isn't linked)/g;
const REG_ARG_CALL = /(\b(?:getEnforcing|requireNativeModule|requireOptionalNativeModule)\)?)\(\s*([A-Za-z_$][\w$]*)\s*\)/g;
/** The string a register last held before \`off\` (within one statement
 *  window), or null when its last assignment there is anything else. */
function hoistedName(source: string, off: number, reg: string): string | null {
  const win = source.slice(Math.max(0, off - 600), off);
  const re = new RegExp(`(?<![\\w$.])${reg.replace(/\$/g, "\\$")}\\s*=(?!=)\\s*([^;\\n]*)`, "g");
  let last: string | undefined;
  let a: RegExpExecArray | null;
  while ((a = re.exec(win)) !== null) last = a[1];
  const lit = last === undefined ? null : /^"([A-Z][\w$]*)"\s*$/.exec(last);
  return lit === null ? null : lit[1]!;
}
const IS_NULL_MSG = /NativeModule\.([A-Z][\w$]*) is null\. To fix/g;
const LINKED_OR_THROW = /\.([A-Z][\w$]*)\s*\?\s*[\w$.]*\.\1\s*:\s*new\s+Proxy\s*\(/g;

function readOverride(path: string | undefined): NativeOverride {
  if (path === undefined || !existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as NativeOverride;
}

/** The override file for an original bundle path (`boot-native.json` in its
 *  directory), or undefined. */
export function overrideFor(originalPath: string): string | undefined {
  const p = join(dirname(originalPath), NATIVE_OVERRIDE_FILE);
  return existsSync(p) ? p : undefined;
}

/** Derive the manifest for one bundle source (the original's), per the rule
 *  in this file's header. */
export function deriveNativeManifest(source: string, override: NativeOverride | string | undefined = undefined): NativeManifest {
  const ov = typeof override === "string" || override === undefined ? readOverride(override) : override;
  const { required, spec } = bundleEvidence(source);
  const absent = new Set([...(ov.absent ?? []), ...RN_CORE_ABSENT]);
  const present: Record<string, NativeConstants> = {};
  const add = (name: string, c?: NativeConstants): void => { present[name] = { ...(KNOWN_CONSTANTS[name] ?? {}), ...(c ?? {}) }; };
  for (const [k, v] of Object.entries(RN_CORE_PRESENT)) if (!(ov.absent ?? []).includes(k)) add(k, v);
  for (const n of [...required, ...spec]) if (!absent.has(n) && !(n in present)) add(n);
  for (const [k, v] of Object.entries(ov.present ?? {})) add(k, v === true ? undefined : v);
  // An Expo module (\`requireNativeModule('X')\`) is reachable only through
  // expo-modules-core's installer, so a required one implies it.
  if (!("ExpoModulesCore" in present) && !absent.has("ExpoModulesCore") && /requireNativeModule\)?\(/.test(source)) add("ExpoModulesCore");
  // An app built with Expo's tooling embeds its app config (expo's Gradle
  // plugin writes assets/app.config, which expo-constants exposes as
  // \`manifest\`); expo-linking throws at module eval without one. The real
  // config is in the APK, not the bundle: stand in a minimal one (with a fixed
  // URI scheme: a standalone app's deep links need one), unless
  // boot-native.json supplies the real \`ExponentConstants.manifest\`.
  const ec = present.ExponentConstants;
  if (ec !== undefined && ec.manifest === null && !ovSetsManifest(ov) && /\bexpoConfig\b/.test(source)) present.ExponentConstants = { ...ec, manifest: EMBEDDED_MANIFEST };
  const sorted: Record<string, NativeConstants> = {};
  for (const k of Object.keys(present).sort()) sorted[k] = present[k]!;
  const jsi = jsiGlobalEvidence(source);
  const inst = installGlobalEvidence(source);
  const vals = jsiValueEvidence(source);
  return { schema: "boot-native/1", present: sorted, ...(jsi.length > 0 ? { jsiGlobals: jsi } : {}), ...(inst.length > 0 ? { installGlobals: inst } : {}), ...(vals !== undefined ? { jsiValues: vals } : {}) };
}

/** `global.__<x>ModuleProxy` read (not assigned) by the bundle, when the bundle
 *  has no installer call of its own: from reanimated 2.3 / worklets the library
 *  calls `<X>Module.installTurboModule()` first (the host's installTurboModule
 *  hook stands the global in then, as on a device, where it is undefined
 *  until that call); before that the native package installs it at startup.
 *  `__turboModuleProxy` is the host's own (always provided). */
export function jsiGlobalEvidence(source: string): string[] {
  if (/\binstallTurboModule\b/.test(source)) return [];
  const out = new Set<string>();
  JSI_GLOBAL_READ.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSI_GLOBAL_READ.exec(source)) !== null) if (m[1] !== "__turboModuleProxy") out.add(m[1]!);
  return [...out].sort();
}

const JSI_GLOBAL_READ = /\.(__[a-z][\w$]*ModuleProxy)(?![\w$])(?!\s*=[^=])/g;

/** #37612: names a native `install()` defines on the global object. A JSI
 *  library (MMKV-style storage) calls `<NativeModule>.install()` and then
 *  checks its functions on the global, usually read through an alias (a
 *  default import of `global`, webpack's `__webpack_require__.g`,
 *  `globalThis`): `let r1 = m["default"]; typeof r1.getStringMMKV`. Evidence:
 *  a member read `<alias>.N` shortly after an alias binding, within
 *  INSTALL_WINDOW characters of an `.install()` call (the library's own
 *  installer module: its isLoaded/init pair). Web/host globals a bundle
 *  feature-tests are excluded. The host defines each only if still
 *  undefined when `install()` runs, so a JS mock that defines one wins. */
export function installGlobalEvidence(source: string): string[] {
  const out = new Set<string>();
  const call = /\.install\(\s*\)/g;
  let c: RegExpExecArray | null;
  while ((c = call.exec(source)) !== null) {
    const lo = Math.max(0, c.index - INSTALL_WINDOW);
    const near = source.slice(lo, Math.min(source.length, c.index + INSTALL_WINDOW));
    const alias = /(?<![\w$.])([\w$]+)\s*=\s*(?:[\w$]+\["default"\]|[\w$]+\.g|global|globalThis)\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = alias.exec(near)) !== null) {
      const v = m[1]!.replace(/\$/g, "\\$");
      const win = near.slice(m.index + m[0].length, m.index + m[0].length + 400);
      const read = new RegExp(`(?<![\\w$.])${v}\\.([A-Za-z_][\\w]*)(?![\\w$])(?!\\s*=[^=])`, "g");
      let r: RegExpExecArray | null;
      while ((r = read.exec(win)) !== null) if (!HOST_GLOBALS.has(r[1]!) && !/ModuleProxy$/.test(r[1]!)) out.add(r[1]!);
    }
    // …or read straight off webpack's global alias, no register in between
    // (#37622, quick-sqlite: \`r6 = r5.g.__QuickSQLiteProxy;\`); a name the
    // engine itself defines (Promise, Error, ...) is no install global. The
    // engine's names are the fixed ENGINE_GLOBALS list, never Node's own
    // globalThis (boothost reviews: that made the manifest depend on the
    // Node version running hbc2js; Node 21 added navigator, 22 WebSocket).
    const direct = /(?<![\w$.])[\w$]+\.g\.([A-Za-z_][\w$]*)(?![\w$])(?!\s*=[^=])/g;
    while ((m = direct.exec(near)) !== null) if (!HOST_GLOBALS.has(m[1]!) && !ENGINE_GLOBALS.has(m[1]!) && !/ModuleProxy$/.test(m[1]!)) out.add(m[1]!);
  }
  return [...out].sort();
}

const INSTALL_WINDOW = 3000;

/** Corpus a15: reanimated 3's native part defines `_REANIMATED_VERSION_CPP`
 *  (its own version) and the JS throws unless it equals the bundle's
 *  `jsVersion` module (`e.jsVersion="3.3.0"`, or decompiled `r1 = "3.3.0";
 *  r2.jsVersion = r1;`): the native half ships with that same JS, so the
 *  stand-in is the bundle's jsVersion. Only when the bundle reads the global. */
export function jsiValueEvidence(source: string): Record<string, string> | undefined {
  if (!/\._REANIMATED_VERSION_CPP(?![\w$])(?!\s*=[^=])/.test(source)) return undefined;
  const lit = /\.jsVersion\s*=\s*["']([0-9][\w.+-]*)["']/.exec(source);
  if (lit !== null) return { _REANIMATED_VERSION_CPP: lit[1]! };
  const reg = /(?<![\w$.])([\w$]+)\s*=\s*["']([0-9][\w.+-]*)["']\s*;\s*[\w$]+\.jsVersion\s*=\s*\1\s*;/.exec(source);
  return reg !== null ? { _REANIMATED_VERSION_CPP: reg[2]! } : undefined;
}

/** Names the engine side of a boot defines before any native install() runs,
 *  so a bundle's `X.g.<name>` read is a feature test, not install evidence:
 *  the ECMAScript globals Hermes ships (any HBC version this tool boots;
 *  newer built-ins are listed too, a bundle feature-tests them), Hermes's
 *  own host functions, `Object.prototype` members (reachable through any
 *  global object), and the web/RN-polyfill globals a bundle probes. A fixed
 *  list on purpose: it replaced `name in globalThis` (Node's global object),
 *  and Node-only names (Buffer's modules, process, require) are out. It is
 *  distinct from HOST_GLOBALS below (also excluded on the alias-read path)
 *  and from src/artifact/host-globals.ts, the curated, hash-pinned list of
 *  the RN JS<->native boundary used by the artifact builder: merging either
 *  would change the alias-read exclusions or that pinned hash. */
const ENGINE_GLOBALS = new Set([
  // ECMAScript
  "Object", "Function", "Array", "String", "Number", "Boolean", "Symbol", "BigInt", "Math", "JSON", "Reflect", "Proxy", "Promise",
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "SuppressedError",
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry", "Iterator", "DisposableStack", "AsyncDisposableStack",
  "ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "Date", "RegExp", "Intl", "Temporal", "WebAssembly", "globalThis", "NaN", "Infinity", "undefined", "eval", "isFinite", "isNaN",
  "parseFloat", "parseInt", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "escape", "unescape",
  // Object.prototype
  "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "toString", "valueOf",
  "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "__proto__",
  // Hermes host functions and timers
  "print", "gc", "console", "global", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate",
  "queueMicrotask", "structuredClone",
  // web / RN-polyfill globals a bundle feature-tests
  "WebSocket", "XMLHttpRequest", "Blob", "File", "FileReader", "FormData", "Headers", "Request", "Response", "AbortController",
  "AbortSignal", "Event", "EventTarget", "CustomEvent", "DOMException", "TextEncoder", "TextDecoder", "URLSearchParams",
  "Navigator", "Performance", "Storage", "Crypto", "MessageChannel", "BroadcastChannel", "ReadableStream", "WritableStream",
  "TransformStream", "Buffer",
]);

const HOST_GLOBALS = new Set(["g", "atob", "btoa", "fetch", "URL", "NitroModulesProxy", "location", "navigator", "document", "window", "self", "process", "performance", "crypto", "localStorage", "sessionStorage", "indexedDB", "chrome", "Deno", "Bun", "HermesInternal", "nativeCallSyncHook", "nativeFabricUIManager", "nativeModuleProxy", "nativePerformanceNow", "nativeLoggingHook", "__fbBatchedBridge", "__turboModuleProxy", "RN$Bridgeless", "RN$AppRegistry", "ErrorUtils", "expo", "__DEV__", "__REACT_DEVTOOLS_GLOBAL_HOOK__"]);
