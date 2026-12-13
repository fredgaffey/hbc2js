// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Flags } from "./args.ts";
import { detectPlatform } from "./detect.ts";
import { handleStatus } from "./status.ts";
import type { CaptureContext, ScreenshotResult, TextResult, Capture } from "./types.ts";

// --- capture edge (the only impure part; never run in the gate) ---------------

export function safeRun(file: string, args: readonly string[]): string | null {
  const r = spawnSync(file, args, { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

export function safeRunBuffer(file: string, args: readonly string[]): Buffer | null {
  const r = spawnSync(file, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

export function saveBuffer(buf: Buffer, prefix: string): string {
  const path = join(tmpdir(), `hbc2js-device-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
  writeFileSync(path, buf);
  return path;
}

export function defaultScreenshot({ platform, serial, udid }: CaptureContext): ScreenshotResult | null {
  if (platform === "android") {
    const args = serial ? ["-s", serial, "exec-out", "screencap", "-p"] : ["exec-out", "screencap", "-p"];
    const buf = safeRunBuffer("adb", args);
    if (!buf || buf.length === 0) return null;
    return { buffer: buf, capturePathSource: "adb-exec-out-screencap" };
  }
  if (platform === "ios") {
    const path = join(tmpdir(), `hbc2js-device-simctl-shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
    const target = udid ?? "booted";
    const r = spawnSync("xcrun", ["simctl", "io", target, "screenshot", path], { encoding: "utf8" });
    if (r.error || r.status !== 0) return null;
    try {
      const buf = readFileSync(path);
      return { buffer: buf, capturePath: path, capturePathSource: "simctl-io-screenshot" };
    } catch {
      return null;
    }
  }
  return null;
}

export function defaultText({ platform, serial }: CaptureContext): TextResult {
  if (platform === "android") {
    const args = serial
      ? ["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"]
      : ["exec-out", "uiautomator", "dump", "/dev/tty"];
    const out = safeRun("adb", args);
    if (out && out.includes("<?xml")) return { text: out, textSource: "uiautomator-dump" };
    return { text: null, textSource: "uiautomator-failed" };
  }
  if (platform === "ios") {
    return { text: null, textSource: "no-ios-accessibility-dump" };
  }
  return { text: null, textSource: "unknown-platform" };
}

// --- capture edge for status (T4; impure, never run in the gate) --------------

export function defaultLock({ platform, serial }: CaptureContext): string | null {
  if (platform === "android") {
    const args = serial ? ["-s", serial, "shell", "dumpsys", "window"] : ["shell", "dumpsys", "window"];
    return safeRun("adb", args);
  }
  return null; // iOS: simulators have no queryable lock-screen state
}

export function defaultProcess({ platform, serial, udid, app }: CaptureContext): string | null {
  if (platform === "android") {
    if (!app) return null;
    const shellCmd = `ps -A -o PID,ETIME,NAME | grep ${app}`;
    const args = serial ? ["-s", serial, "shell", shellCmd] : ["shell", shellCmd];
    return safeRun("adb", args);
  }
  if (platform === "ios") {
    if (!app) return null;
    const target = udid ?? "booted";
    const listOut = safeRun("xcrun", ["simctl", "spawn", target, "launchctl", "list"]);
    if (!listOut) return null;
    const line = listOut.split(/\r?\n/).find((l) => l.includes(app));
    if (!line) return null;
    const pid = line.trim().split(/\s+/)[0];
    if (!pid || pid === "-") return null;
    const etimeOut = safeRun("ps", ["-o", "etime=", "-p", pid]);
    if (!etimeOut) return null;
    return `${pid} ${etimeOut.trim()} ${app}`;
  }
  return null;
}

export function defaultDeployedBundleSha({ platform, serial, udid, app }: CaptureContext, deployedBundlePath: string | null): string | null {
  if (!deployedBundlePath) return null;
  if (platform === "android") {
    const shellCmd = `sha256sum ${deployedBundlePath}`;
    const args = serial ? ["-s", serial, "shell", shellCmd] : ["shell", shellCmd];
    return safeRun("adb", args);
  }
  if (platform === "ios") {
    if (!app) return null;
    const target = udid ?? "booted";
    const containerOut = safeRun("xcrun", ["simctl", "get_app_container", target, app, "data"]);
    if (!containerOut) return null;
    const fullPath = join(containerOut.trim(), deployedBundlePath);
    return safeRun("shasum", ["-a", "256", fullPath]);
  }
  return null;
}

export function defaultColdLaunchRuns(runs: number, { platform, serial, udid, app }: CaptureContext): string[] {
  const logs: string[] = [];
  for (let i = 0; i < runs; i++) {
    if (platform === "android") {
      const s = serial ? ["-s", serial] : [];
      if (app) {
        spawnSync("adb", [...s, "shell", "am", "force-stop", app]);
      }
      safeRun("adb", [...s, "logcat", "-c"]);
      if (app) {
        spawnSync("adb", [...s, "shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"]);
      }
      logs.push(safeRun("adb", [...s, "logcat", "-d"]) ?? "");
    } else if (platform === "ios") {
      if (app) {
        spawnSync("xcrun", ["simctl", "terminate", udid ?? "booted", app]);
        spawnSync("xcrun", ["simctl", "launch", udid ?? "booted", app]);
      }
      logs.push(safeRun("xcrun", ["simctl", "spawn", udid ?? "booted", "log", "show", "--last", "30s"]) ?? "");
    } else {
      logs.push("");
    }
  }
  return logs;
}

export function blockingSleepMs(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export function defaultCapture(flags: Partial<Flags> = {}, env: NodeJS.ProcessEnv = process.env): Capture {
  const cap: Capture = {
    adbDevices: () => safeRun("adb", ["devices", "-l"]),
    simctlList: () => safeRun("xcrun", ["simctl", "list", "devices"]),
    screenshot: defaultScreenshot,
    text: defaultText,
    saveCapture: (buf: Buffer) => saveBuffer(buf, "shot"),
    saveThumb: (buf: Buffer) => saveBuffer(buf, "thumb"),
    lock: defaultLock,
    process: defaultProcess,
    deployedBundleSha: (ctx: CaptureContext) => defaultDeployedBundleSha(ctx, flags.deployedBundlePath ?? env.HBC2JS_DEVICE_DEPLOYED_BUNDLE_PATH ?? null),
    coldLaunchRuns: defaultColdLaunchRuns,
    now: () => Date.now(),
    sleep: blockingSleepMs,
  };
  // `shot`/`time` call `capture.status()` (no args) to gate on
  // `refusalForStatus` -- wire it to a real measurement via the same
  // detect+handleStatus path `main()` uses, so a real device no longer needs
  // `--status-json` to unblock `shot`. `--status-json`/`HBC2JS_DEVICE_STATUS_JSON`
  // stay a permanent escape hatch (checked first in `readStatusForShot`) for
  // hand debugging or a recorded status when no live capture is wired.
  cap.status = () => {
    const serial = flags.serial ?? env.HBC2JS_DEVICE_SERIAL ?? null;
    const udid = flags.udid ?? env.HBC2JS_DEVICE_UDID ?? null;
    const platform = flags.platform ?? env.HBC2JS_DEVICE_PLATFORM ?? null;
    const detected = detectPlatform({
      platform, serial, udid,
      adbDevicesText: serial ? null : cap.adbDevices(),
      simctlListText: udid ? null : cap.simctlList(),
    });
    const result = handleStatus({ detected, flags: flags as Flags, env, capture: cap });
    return result.ok ? result.payload : null;
  };
  return cap;
}
