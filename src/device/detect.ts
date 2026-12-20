// Moved verbatim from device.ts (device split D1); see device.ts for the overview.

export type Platform = "android" | "ios";

export interface AdbDeviceRow {
  serial: string;
  state: string;
  info: string;
}

export interface SimctlDeviceRow {
  name: string;
  udid: string;
  state: string;
}

// --- pure: parse recorded `adb devices -l` ------------------------------------

/** Parse `adb devices -l` text into `{serial, state, info}` rows. */
export function parseAdbDevices(text: string | null | undefined): AdbDeviceRow[] {
  const out: AdbDeviceRow[] = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("List of devices")) continue;
    if (line.startsWith("*")) continue; // adb daemon chatter
    const m = line.match(/^(\S+)\s+(\S+)(?:\s+(.*))?$/);
    if (!m) continue;
    out.push({ serial: m[1] as string, state: m[2] as string, info: m[3] ?? "" });
  }
  return out;
}

/** Parse `xcrun simctl list devices` text into `{name, udid, state}` rows. */
export function parseSimctlDevices(text: string | null | undefined): SimctlDeviceRow[] {
  const out: SimctlDeviceRow[] = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^(.*?)\s+\(([0-9A-Fa-f-]{36})\)\s+\((\w+)\)\s*$/);
    if (!m) continue;
    out.push({ name: m[1] as string, udid: m[2] as string, state: m[3] as string });
  }
  return out;
}

// --- pure: identity / platform detection --------------------------------------

export interface DetectAndroidSerialResult {
  serial: string | null;
  serialSource: string;
}

/** Resolve the Android serial from recorded `adb devices -l` text. */
export function detectAndroidSerial(adbDevicesText: string | null | undefined): DetectAndroidSerialResult {
  const ready = parseAdbDevices(adbDevicesText).filter((d) => d.state === "device");
  if (ready.length === 1) return { serial: (ready[0] as AdbDeviceRow).serial, serialSource: "single-adb-device" };
  if (ready.length === 0) return { serial: null, serialSource: "no-adb-device" };
  return { serial: null, serialSource: "multiple-adb-devices" };
}

export interface DetectIosUdidResult {
  udid: string | null;
  udidSource: string;
}

/** Resolve the booted-simulator udid from recorded `simctl list devices` text. */
export function detectIosUdid(simctlListText: string | null | undefined): DetectIosUdidResult {
  const booted = parseSimctlDevices(simctlListText).filter((d) => d.state === "Booted");
  if (booted.length === 1) return { udid: (booted[0] as SimctlDeviceRow).udid, udidSource: "single-booted-sim" };
  if (booted.length === 0) return { udid: null, udidSource: "no-booted-sim" };
  return { udid: null, udidSource: "multiple-booted-sims" };
}

export interface DetectPlatformOptions {
  platform?: string | null;
  serial?: string | null;
  udid?: string | null;
  adbDevicesText?: string | null;
  simctlListText?: string | null;
}

export interface DetectedPlatform {
  platform: Platform | null;
  platformSource: string;
  serial: string | null;
  serialSource: string;
  udid: string | null;
  udidSource: string;
}

/**
 * Decide the target platform and identity. Explicit `serial`/`udid` (flag or
 * env) pin the platform; `platform` forces the choice; otherwise auto-detect
 * from the recorded `adbDevicesText` / `simctlListText`. Always returns
 * platform + serial + udid each with a `*Source` sibling.
 */
export function detectPlatform(opts: DetectPlatformOptions = {}): DetectedPlatform {
  const {
    platform: platformFlag = null,
    serial: serialFlag = null,
    udid: udidFlag = null,
    adbDevicesText = null,
    simctlListText = null,
  } = opts;

  if (serialFlag) {
    return {
      platform: "android", platformSource: "serial-flag-or-env",
      serial: serialFlag, serialSource: "flag-or-env",
      udid: null, udidSource: "not-ios",
    };
  }
  if (udidFlag) {
    return {
      platform: "ios", platformSource: "udid-flag-or-env",
      serial: null, serialSource: "not-android",
      udid: udidFlag, udidSource: "flag-or-env",
    };
  }

  const android = adbDevicesText === null
    ? { serial: null, serialSource: "adb-not-run" }
    : detectAndroidSerial(adbDevicesText);
  const ios = simctlListText === null
    ? { udid: null, udidSource: "simctl-not-run" }
    : detectIosUdid(simctlListText);

  if (platformFlag === "android") {
    return { platform: "android", platformSource: "platform-flag", ...android, udid: null, udidSource: "not-ios" };
  }
  if (platformFlag === "ios") {
    return { platform: "ios", platformSource: "platform-flag", serial: null, serialSource: "not-android", ...ios };
  }

  const hasAndroid = android.serial !== null;
  const hasIos = ios.udid !== null;
  if (hasAndroid && !hasIos) return { platform: "android", platformSource: "single-adb-device", ...android, ...ios };
  if (hasIos && !hasAndroid) return { platform: "ios", platformSource: "single-booted-sim", ...android, ...ios };
  if (hasAndroid && hasIos) return { platform: null, platformSource: "both-android-and-ios-present", ...android, ...ios };
  return { platform: null, platformSource: "no-device-detected", ...android, ...ios };
}
