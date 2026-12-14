// src/privacy/signatures.ts — the curated SDK signature table behind
// `hbc2js privacy-report` (docs/specs/37-privacy-report.md). Small on
// purpose: each row names the npm packages, React Native native-module names
// (the strings a bundle passes to `NativeModules.X` / TurboModuleRegistry),
// bundled `.so` names and endpoint host suffixes one SDK is known by. A match
// on any of them is evidence, never proof of what the SDK sends; the report
// says which kind of evidence each match is.

export type SdkCategory = "crash-reporting" | "analytics" | "ads" | "attribution" | "ab-testing" | "push" | "session-replay" | "social";

export interface SdkSignature {
  readonly id: string;
  readonly name: string;
  readonly categories: readonly SdkCategory[];
  /** npm package names; an entry ending in "/" is a scope prefix. */
  readonly packages: readonly string[];
  /** Native module names as they appear in the bundle's string table. */
  readonly nativeModules: readonly string[];
  /** Native module names generic enough to be a UI label too: weak evidence. */
  readonly weakNativeModules?: readonly string[];
  /** `lib/<abi>/<name>.so` basenames. */
  readonly soLibs: readonly string[];
  /** Host suffixes: "sentry.io" matches "o1.ingest.sentry.io". */
  readonly hosts: readonly string[];
}

export const SDK_SIGNATURES: readonly SdkSignature[] = [
  { id: "sentry", name: "Sentry", categories: ["crash-reporting"], packages: ["@sentry/"], nativeModules: ["RNSentry"], soLibs: ["libsentry.so", "libsentry-android.so"], hosts: ["sentry.io", "sentry-cdn.com"] },
  { id: "bugsnag", name: "Bugsnag", categories: ["crash-reporting"], packages: ["@bugsnag/"], nativeModules: ["BugsnagReactNative"], soLibs: ["libbugsnag-ndk.so", "libbugsnag-plugin-android-anr.so"], hosts: ["bugsnag.com"] },
  { id: "crashlytics", name: "Firebase Crashlytics", categories: ["crash-reporting"], packages: ["@react-native-firebase/crashlytics"], nativeModules: ["RNFBCrashlyticsModule"], soLibs: ["libcrashlytics.so", "libcrashlytics-common.so", "libcrashlytics-handler.so", "libcrashlytics-trampoline.so"], hosts: ["crashlytics.com"] },
  { id: "firebase-analytics", name: "Firebase / Google Analytics", categories: ["analytics"], packages: ["@react-native-firebase/analytics"], nativeModules: ["RNFBAnalyticsModule"], soLibs: [], hosts: ["app-measurement.com", "google-analytics.com", "analytics.google.com"] },
  { id: "firebase-messaging", name: "Firebase Cloud Messaging", categories: ["push"], packages: ["@react-native-firebase/messaging"], nativeModules: ["RNFBMessagingModule"], soLibs: [], hosts: ["fcm.googleapis.com"] },
  { id: "firebase-remote-config", name: "Firebase Remote Config", categories: ["ab-testing"], packages: ["@react-native-firebase/remote-config"], nativeModules: ["RNFBConfigModule"], soLibs: [], hosts: ["firebaseremoteconfig.googleapis.com"] },
  { id: "expo-push", name: "Expo push service", categories: ["push"], packages: ["expo-notifications"], nativeModules: ["ExpoPushTokenManager"], soLibs: [], hosts: ["exp.host"] },
  { id: "segment", name: "Segment", categories: ["analytics"], packages: ["@segment/analytics-react-native", "@segment/"], nativeModules: ["AnalyticsReactNative"], soLibs: [], hosts: ["segment.io", "segment.com", "segmentapis.com"] },
  { id: "amplitude", name: "Amplitude", categories: ["analytics", "ab-testing"], packages: ["@amplitude/"], nativeModules: ["AmplitudeReactNative"], soLibs: [], hosts: ["amplitude.com"] },
  { id: "mixpanel", name: "Mixpanel", categories: ["analytics"], packages: ["mixpanel-react-native"], nativeModules: ["MixpanelReactNative"], soLibs: [], hosts: ["mixpanel.com"] },
  { id: "appsflyer", name: "AppsFlyer", categories: ["attribution"], packages: ["react-native-appsflyer"], nativeModules: ["RNAppsFlyer"], soLibs: [], hosts: ["appsflyer.com", "appsflyersdk.com"] },
  { id: "adjust", name: "Adjust", categories: ["attribution"], packages: ["react-native-adjust"], nativeModules: [], weakNativeModules: ["Adjust"], soLibs: [], hosts: ["adjust.com", "adj.st"] },
  { id: "branch", name: "Branch", categories: ["attribution"], packages: ["react-native-branch"], nativeModules: ["RNBranch"], soLibs: [], hosts: ["branch.io", "app.link", "bnc.lt"] },
  { id: "facebook", name: "Facebook SDK", categories: ["social", "analytics", "attribution"], packages: ["react-native-fbsdk-next", "react-native-fbsdk"], nativeModules: ["FBAppEventsLogger", "FBLoginManager", "FBSettings"], soLibs: [], hosts: ["graph.facebook.com", "connect.facebook.net"] },
  { id: "admob", name: "Google AdMob / Mobile Ads", categories: ["ads"], packages: ["react-native-google-mobile-ads", "@react-native-firebase/admob"], nativeModules: ["RNGoogleMobileAdsModule"], soLibs: [], hosts: ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "admob.com"] },
  { id: "applovin", name: "AppLovin MAX", categories: ["ads"], packages: ["react-native-applovin-max"], nativeModules: ["AppLovinMAX"], soLibs: [], hosts: ["applovin.com", "applvn.com"] },
  { id: "onesignal", name: "OneSignal", categories: ["push", "analytics"], packages: ["react-native-onesignal"], nativeModules: ["RCTOneSignalEventEmitter"], weakNativeModules: ["OneSignal"], soLibs: [], hosts: ["onesignal.com"] },
  { id: "clevertap", name: "CleverTap", categories: ["analytics", "push"], packages: ["clevertap-react-native"], nativeModules: ["CleverTapReact"], soLibs: [], hosts: ["clevertap-prod.com", "wzrkt.com"] },
  { id: "braze", name: "Braze", categories: ["analytics", "push"], packages: ["@braze/react-native-sdk", "react-native-appboy-sdk"], nativeModules: ["BrazeReactBridge", "AppboyReactBridge"], soLibs: [], hosts: ["braze.com", "braze.eu", "appboy.com"] },
  { id: "datadog", name: "Datadog RUM", categories: ["crash-reporting", "analytics", "session-replay"], packages: ["@datadog/"], nativeModules: ["DdSdk", "DdRum"], soLibs: [], hosts: ["datadoghq.com", "datadoghq.eu", "ddog-gov.com"] },
  { id: "newrelic", name: "New Relic", categories: ["crash-reporting", "analytics"], packages: ["newrelic-react-native-agent"], nativeModules: [], soLibs: [], hosts: ["newrelic.com", "nr-data.net"] },
  { id: "instabug", name: "Instabug", categories: ["crash-reporting", "session-replay"], packages: ["instabug-reactnative"], nativeModules: [], weakNativeModules: ["Instabug"], soLibs: [], hosts: ["instabug.com"] },
  { id: "launchdarkly", name: "LaunchDarkly", categories: ["ab-testing"], packages: ["launchdarkly-react-native-client-sdk", "@launchdarkly/"], nativeModules: ["LaunchdarklyReactNativeClient"], soLibs: [], hosts: ["launchdarkly.com"] },
  { id: "statsig", name: "Statsig", categories: ["ab-testing", "analytics"], packages: ["statsig-react-native", "@statsig/"], nativeModules: [], soLibs: [], hosts: ["statsigapi.net", "statsig.com"] },
  { id: "optimizely", name: "Optimizely", categories: ["ab-testing"], packages: ["@optimizely/"], nativeModules: [], soLibs: [], hosts: ["optimizely.com"] },
  { id: "uxcam", name: "UXCam", categories: ["session-replay"], packages: ["react-native-ux-cam"], nativeModules: ["RNUxcam"], soLibs: [], hosts: ["uxcam.com"] },
  { id: "smartlook", name: "Smartlook", categories: ["session-replay"], packages: ["react-native-smartlook-analytics", "smartlook-react-native-wrapper"], nativeModules: [], soLibs: [], hosts: ["smartlook.com", "smartlook.cloud"] },
];

export function hostMatches(host: string, suffix: string): boolean {
  const h = host.toLowerCase();
  return h === suffix || h.endsWith(`.${suffix}`);
}

export function sdkForHost(host: string, table: readonly SdkSignature[] = SDK_SIGNATURES): SdkSignature[] {
  return table.filter((s) => s.hosts.some((suf) => hostMatches(host, suf)));
}

export function sdkForPackage(pkg: string, table: readonly SdkSignature[] = SDK_SIGNATURES): SdkSignature[] {
  return table.filter((s) => s.packages.some((p) => (p.endsWith("/") ? pkg.startsWith(p) : pkg === p)));
}

export function sdkForSoLib(lib: string, table: readonly SdkSignature[] = SDK_SIGNATURES): SdkSignature[] {
  return table.filter((s) => s.soLibs.includes(lib));
}

/** `strong` is false for a weak (UI-label-like) native module name. */
export function sdkForNativeModuleString(s: string, table: readonly SdkSignature[] = SDK_SIGNATURES): { sdk: SdkSignature; strong: boolean }[] {
  const out: { sdk: SdkSignature; strong: boolean }[] = [];
  for (const sdk of table) {
    if (sdk.nativeModules.includes(s)) out.push({ sdk, strong: true });
    else if (sdk.weakNativeModules?.includes(s) === true) out.push({ sdk, strong: false });
  }
  return out;
}

/** Every native-module string in the table (strong and weak). */
export function allNativeModuleStrings(table: readonly SdkSignature[] = SDK_SIGNATURES): Set<string> {
  return new Set(table.flatMap((s) => [...s.nativeModules, ...(s.weakNativeModules ?? [])]));
}

export type IdentifierKind = "device-id" | "advertising-id" | "hardware-id" | "network-id" | "phone" | "location" | "install-referrer" | "tracking-consent";

export interface IdentifierSignature {
  readonly name: string;
  readonly kind: IdentifierKind;
  /** "api" = a method/constant name a caller reads (stronger); "key" = a
   *  property/field name that may only label data (weaker). */
  readonly shape: "api" | "key";
  /** Shown next to the finding when the name is known to be ambiguous. */
  readonly note?: string;
}

/** Exact string-table entries whose presence in a function means it names an
 *  identifier API or field. Case-sensitive, exact match. */
export const IDENTIFIER_SIGNATURES: readonly IdentifierSignature[] = [
  { name: "getDeviceId", kind: "device-id", shape: "api", note: "ambiguous: react-native-device-info's getDeviceId returns the model name, not a unique id" },
  ...["getUniqueId", "getUniqueIdSync", "syncUniqueId", "getInstanceId", "getInstanceIdSync", "getAndroidId", "getAndroidIdSync", "getFingerprint", "getFingerprintSync", "getInstallationId"].map((name) => ({ name, kind: "device-id" as const, shape: "api" as const })),
  ...["ANDROID_ID", "android_id", "androidId", "uniqueId", "device_id", "installationId"].map((name) => ({ name, kind: "device-id" as const, shape: "key" as const })),
  { name: "deviceId", kind: "device-id", shape: "key", note: "also the WebRTC/media-devices camera or microphone id" },
  ...["getAdvertisingId", "getAdvertisingIdInfo", "AdvertisingIdClient", "getAdvertisingTrackingId", "isLimitAdTrackingEnabled", "getIDFA", "getIdfa"].map((name) => ({ name, kind: "advertising-id" as const, shape: "api" as const })),
  ...["advertisingId", "advertising_id", "idfa", "IDFA", "gaid", "adid", "idfv", "identifierForVendor"].map((name) => ({ name, kind: "advertising-id" as const, shape: "key" as const })),
  ...["getSerialNumber", "getSerialNumberSync", "getIMEI", "getImei", "getMacAddress", "getMacAddressSync"].map((name) => ({ name, kind: "hardware-id" as const, shape: "api" as const })),
  ...["imei", "IMEI", "serialNumber", "macAddress"].map((name) => ({ name, kind: "hardware-id" as const, shape: "key" as const })),
  ...["getIpAddress", "getIpAddressSync", "getCarrier", "getCarrierSync"].map((name) => ({ name, kind: "network-id" as const, shape: "api" as const })),
  ...["getPhoneNumber", "getPhoneNumberSync"].map((name) => ({ name, kind: "phone" as const, shape: "api" as const })),
  ...["getCurrentPosition", "watchPosition", "getCurrentPositionAsync", "watchPositionAsync", "getLastKnownPositionAsync"].map((name) => ({ name, kind: "location" as const, shape: "api" as const })),
  ...["getInstallReferrer", "getInstallReferrerSync"].map((name) => ({ name, kind: "install-referrer" as const, shape: "api" as const })),
  ...["requestTrackingPermissionsAsync", "getTrackingPermissionsAsync", "requestTrackingAuthorization", "trackingAuthorizationStatus"].map((name) => ({ name, kind: "tracking-consent" as const, shape: "api" as const })),
];

const ID_BY_NAME = new Map(IDENTIFIER_SIGNATURES.map((s) => [s.name, s]));

export function identifierSignature(s: string): IdentifierSignature | undefined {
  return ID_BY_NAME.get(s);
}

/** A URL query parameter whose name is an identifier, e.g. `?uniqueId=`. */
export const ID_QUERY_PARAM = /[?&](unique_?id|device_?id|android_?id|idfa|idfv|gaid|adid|advertising_?id|imei|install(?:ation)?_?id)=/i;
