/** The boot host's catalog (design boothost-C, landing plan BH1): the one
 *  file the common "this app needs one more native fact" change edits.
 *  KNOWN: facts every stub device has (RN core, device answers, constants a
 *  well-known module carries once present). RULES: evidence rules over the
 *  original bundle's text, in order (the order is part of the contract, see
 *  fold.ts), each with mandatory examples that the catalog test runs.
 *  The data tables below moved verbatim from native-manifest.ts. */

import type { FactRule, InstallerFact, KnownFact, RuleFact, NativeConstants, RandomShape, RandomValue } from "./facts.ts";
import type { Catalog } from "./fold.ts";
import { bundleEvidence, installGlobalEvidence, jsiGlobalEvidence, jsiValueEvidence } from "./evidence.ts";

const DIMS = { width: 1080, height: 2340, scale: 2.75, fontScale: 1, densityDpi: 440 };

/** RN core native modules an Android release app links (CoreModulesPackage,
 *  MainReactPackage, the C++ TurboModules), with fixed, app-independent
 *  constants where RN reads them at module-eval or render time. */
const RN_CORE_PRESENT: Readonly<Record<string, NativeConstants>> = {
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
const RN_CORE_ABSENT: readonly string[] = [
  "ActionSheetManager", "PushNotificationManager", "KeyboardObserver", "ModalManager", "AccessibilityManager",
  "LinkingManager", "DevLoadingView", "RedBox", "LogBox", "BugReporting", "HMRClient",
];

/** Methods a device answers with a Promise, and the value it resolves to
 *  on a cold start (no deep link). A recording stub otherwise returns
 *  undefined, and module-eval code like `Linking.getInitialURL().then(…)`
 *  (Expensify) throws on both sides. Keyed by module, then method. */
const R = (shape: RandomShape): RandomValue => ({ __hbcRandom: shape });
const PROMISE_METHODS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // Deterministic prelude D4: native random sources, seeded (stream 2).
  ExpoRandom: { getRandomBase64StringAsync: R("base64") },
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
const SYNC_METHODS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // RN core's PerformanceObserver (0.72-0.74) freezes
  // \`getSupportedPerformanceEntryTypes().map(…)\` at module eval (corpus
  // a21): raw entry types MARK, MEASURE, EVENT.
  NativePerformanceObserverCxx: { getSupportedPerformanceEntryTypes: [1, 2, 3] },
  // Deterministic prelude D4: what UUID / nonce polyfills call natively
  // (react-native-get-random-values, expo-crypto, expo-random,
  // react-native-randombytes), answered from the seeded stream 2.
  RNGetRandomValues: { getRandomBase64: R("base64") },
  ExpoCrypto: { getRandomBase64String: R("base64"), getRandomValues: R("fill"), randomUUID: R("uuid") },
  ExpoRandom: { getRandomBase64String: R("base64") },
  RNRandomBytes: { randomBytes: R("bytes-cb") },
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

const entries = <V>(t: Readonly<Record<string, V>>): [string, V][] => Object.entries(t);

/** Native installers every device has, in the order the prelude applies
 *  them (landing plan BH3: the prelude's one generic installer interpreter
 *  reads these; they were name-regex branches in hostStub). The `module`
 *  sources are the bytes the old prelude ran: its \. had collapsed to `.`
 *  inside the template literal, so they match any character there, kept so
 *  for verdict identity (an open finding, not fixed here). */
export const KNOWN_INSTALLERS: readonly InstallerFact[] = [
  // A JSI library's <X>TurboModule.installTurboModule() (worklets,
  // reanimated) installs globalThis.__<x>ModuleProxy, read next.
  { kind: "installer", module: ".([A-Za-z]+?)(?:TurboModule|Module)$", method: "installTurboModule", installs: [{ name: "__{lib}ModuleProxy", value: { stub: "jsiObject" } }], returns: "void" },
  // expo-modules-core's installModules() installs the JSI globalThis.expo.
  { kind: "installer", module: "ExpoModulesCore$", method: "installModules", installs: [{ name: "expo", value: { stub: "expo" } }], returns: "void" },
  // react-native-nitro-modules: install() installs NitroModulesProxy and is void.
  { kind: "installer", module: ".NitroModules$", method: "install", installs: [{ name: "NitroModulesProxy", value: { stub: "jsiObject" } }], returns: "void" },
  // #37612: a bridge module's JSI installer install() returns true (the
  // install-globals rule adds what it defines).
  { kind: "installer", module: "", method: "install", installs: [], returns: "true" },
];

/** Unconditional facts, from the tables above (their order is the order the
 *  prelude's serialised tables keep). */
export const KNOWN: readonly KnownFact[] = [
  ...entries(RN_CORE_PRESENT).map(([name, constants]): KnownFact => ({ kind: "module", name, constants })),
  ...RN_CORE_ABSENT.map((name): KnownFact => ({ kind: "absent", name })),
  ...entries(KNOWN_CONSTANTS).map(([module, constants]): KnownFact => ({ kind: "constants", module, constants })),
  ...entries(SYNC_METHODS).flatMap(([module, t]) => entries(t).map(([method, value]): KnownFact => ({ kind: "sync", module, method, value }))),
  ...entries(PROMISE_METHODS).flatMap(([module, t]) => entries(t).map(([method, value]): KnownFact => ({ kind: "promise", module, method, value }))),
  ...KNOWN_INSTALLERS,
];

const fn = { stub: "emptyFn" } as const;

/** Evidence rules, in fold order. */
export const RULES: readonly FactRule[] = [
  {
    id: "spec31-L4-evidence",
    why: "A module the bundle requires (getEnforcing, an unguarded requireNativeModule, a chain's tail, a JSI installer...) or a library's own codegen spec: native-manifest.ts header, rules 3-4.",
    derive: (s) => { const { required, spec } = bundleEvidence(s); return [...required, ...spec].map((name): RuleFact => ({ kind: "module", name })); },
    examples: [
      { bundle: `x = r(d[0]).TurboModuleRegistry.getEnforcing("AppFoo");`, expect: [{ kind: "module", name: "AppFoo" }] },
      { bundle: `x = NativeModules.A && 1;`, expect: "none" },
    ],
  },
  {
    id: "expo-core-implied",
    why: "An Expo module (requireNativeModule) is reachable only through expo-modules-core's installer, so any such call implies ExpoModulesCore.",
    derive: (s) => /requireNativeModule\)?\(/.test(s) ? [{ kind: "module", name: "ExpoModulesCore" }] : [],
    examples: [
      { bundle: `m = r(d[1]).requireNativeModule(name);`, expect: [{ kind: "module", name: "ExpoModulesCore" }] },
      { bundle: `m = r(d[1]).requireOptionalNativeModule(name);`, expect: "none" },
    ],
  },
  {
    id: "expo-embedded-manifest",
    why: "An app built with Expo's tooling embeds its app config, which expo-constants exposes as manifest (expo-linking throws without one); a minimal stand-in unless boot-native.json sets the real one.",
    derive: (s) => /\bexpoConfig\b/.test(s) ? [{ kind: "constants", module: "ExponentConstants", constants: { manifest: EMBEDDED_MANIFEST } }] : [],
    examples: [
      { bundle: `c = Constants.expoConfig;`, expect: [{ kind: "constants", module: "ExponentConstants", constants: { manifest: EMBEDDED_MANIFEST } }] },
      { bundle: `c = Constants.manifest2;`, expect: "none" },
    ],
  },
  {
    id: "a08-jsi-startup-proxies",
    why: "A global.__<x>ModuleProxy read with no installer call of the bundle's own is installed by the native package at startup (reanimated 2.0-2.2).",
    derive: (s) => jsiGlobalEvidence(s).map((name): RuleFact => ({ kind: "global", name, at: "startup", value: { stub: "jsi" } })),
    examples: [
      { bundle: `p = global.__reanimatedModuleProxy;`, expect: [{ kind: "global", name: "__reanimatedModuleProxy", at: "startup", value: { stub: "jsi" } }] },
      { bundle: `M.installTurboModule(); p = global.__reanimatedModuleProxy;`, expect: "none" },
    ],
  },
  {
    id: "#37612-install-globals",
    why: "A JSI library's install() defines functions on the global object that the bundle then reads (MMKV-style storage); today any stub's install() defines all of them.",
    derive: (s) => { const names = installGlobalEvidence(s); return names.length === 0 ? [] : [{ kind: "installer", module: "", method: "install", installs: names.map((name) => ({ name, value: fn })), returns: "true" }]; },
    examples: [
      { bundle: `r0 = r1.install();\nr6 = r5.g.__QuickSQLiteProxy;`, expect: [{ kind: "installer", module: "", method: "install", installs: [{ name: "__QuickSQLiteProxy", value: fn }], returns: "true" }] },
      { bundle: `r6 = r5.g.__QuickSQLiteProxy;`, expect: "none" },
    ],
  },
  {
    id: "a15-reanimated-version",
    why: "Reanimated 3's native half defines _REANIMATED_VERSION_CPP equal to the JS it ships with; the bundle throws unless it matches its jsVersion.",
    derive: (s) => entries(jsiValueEvidence(s) ?? {}).map(([name, v]): RuleFact => ({ kind: "global", name, at: "startup", value: { json: v } })),
    examples: [
      { bundle: `if (g._REANIMATED_VERSION_CPP !== v) throw e; e.jsVersion="3.3.0";`, expect: [{ kind: "global", name: "_REANIMATED_VERSION_CPP", at: "startup", value: { json: "3.3.0" } }] },
      { bundle: `e.jsVersion="3.3.0";`, expect: "none" },
    ],
  },
];

export const CATALOG: Catalog = { known: KNOWN, rules: RULES };
