// Moved verbatim from device.ts (device split D1); see device.ts for the overview.

export const USAGE = `Usage: hbc2js device <shot|status|time> [flags]

  shot     capture a frame and classify it (black|uniform|redbox|logbox|content)
  status   lock / deployed-bundle-sha / mode-seed-env / pid / restarting
  time     --runs N cold-launch timing medians (launch, first content, interactive)

Shared flags (identity may also come from env):
  --json                 one JSON object on stdout (human text otherwise)
  --serial <s>           Android device serial      (env HBC2JS_DEVICE_SERIAL)
  --udid <u>             iOS simulator udid          (env HBC2JS_DEVICE_UDID)
  --app <id>             application identity (Android package id or iOS
                         bundle id)                  (env HBC2JS_DEVICE_APP)
  --package <id>         alias for --app (Android)
  --bundle-id <id>       alias for --app (iOS)
  --platform android|ios override auto-detection      (env HBC2JS_DEVICE_PLATFORM)
  --seam <path>          host app seam file           (env HBC2JS_DEVICE_SEAM)
  --runs <N>             time only: number of cold launches
  --burst <N>            shot only: capture N frames from one command
                         (1-500; requires --interval)
  --interval <ms>        shot only: requested spacing between frames
                         (0-60000ms; requires --burst; a slow capture still
                         reports its REAL elapsed time, per frame, never the
                         requested spacing)
  --status-json <path>   shot/time only: a recorded status object to gate on
                         (env HBC2JS_DEVICE_STATUS_JSON; a permanent escape
                         hatch for hand debugging -- \`shot\`'s default
                         capture.status() also shells out to real \`status\`
                         measurement)
  --expected-bundle <path>       status only: local path to the just-built
                                  bundle; hashed directly
                                  (env HBC2JS_DEVICE_EXPECTED_BUNDLE)
  --deployed-bundle-path <path>  status only: path of the deployed bundle on
                                  the device / inside the app container
                                  (env HBC2JS_DEVICE_DEPLOYED_BUNDLE_PATH)
  -h, --help             this message

Exit code: 0 when it measured (a verdict, even "black", exits 0); 2 when it
could not measure (bad usage, no device, or a refusal). See docs/specs/30-device.md.`;

// --- arg parsing --------------------------------------------------------------

export interface Flags {
  json: boolean;
  help: boolean;
  serial: string | null;
  udid: string | null;
  app: string | null;
  platform: string | null;
  seam: string | null;
  runs: number | null;
  statusJson: string | null;
  expectedBundle: string | null;
  deployedBundlePath: string | null;
  // H7: burst capture (`device shot --burst N --interval <ms>`). Optional so
  // every pre-existing Flags object literal (tests included) still
  // typechecks without naming these two; `parseArgs` always sets them.
  burst?: number | null;
  interval?: number | null;
}

export interface ParsedArgs {
  subcommand: string | null;
  flags: Flags;
  errors: string[];
}

/** Parse argv (already sliced past node + script) into subcommand + flags. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags: Flags = {
    json: false, help: false,
    serial: null, udid: null, app: null,
    platform: null, seam: null, runs: null, statusJson: null,
    expectedBundle: null, deployedBundlePath: null,
    burst: null, interval: null,
  };
  const errors: string[] = [];
  let subcommand: string | null = null;
  let sawBurst = false, sawInterval = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (subcommand === null && !a.startsWith("-")) { subcommand = a; continue; }
    switch (a) {
      case "--json": flags.json = true; break;
      case "-h": case "--help": flags.help = true; break;
      case "--serial": flags.serial = argv[++i] ?? null; break;
      case "--udid": flags.udid = argv[++i] ?? null; break;
      case "--app": flags.app = argv[++i] ?? null; break;
      case "--package": flags.app = argv[++i] ?? null; break; // alias (Android)
      case "--bundle-id": flags.app = argv[++i] ?? null; break; // alias (iOS)
      case "--platform": flags.platform = argv[++i] ?? null; break;
      case "--seam": flags.seam = argv[++i] ?? null; break;
      case "--runs": flags.runs = Number(argv[++i]); break;
      case "--status-json": flags.statusJson = argv[++i] ?? null; break;
      case "--expected-bundle": flags.expectedBundle = argv[++i] ?? null; break;
      case "--deployed-bundle-path": flags.deployedBundlePath = argv[++i] ?? null; break;
      case "--burst": {
        sawBurst = true;
        const raw = argv[++i];
        const n = raw === undefined ? NaN : Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 500) {
          errors.push(`--burst must be an integer between 1 and 500 (got ${JSON.stringify(raw ?? null)})`);
        } else {
          flags.burst = n;
        }
        break;
      }
      case "--interval": {
        sawInterval = true;
        const raw = argv[++i];
        const n = raw === undefined ? NaN : Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > 60000) {
          errors.push(`--interval must be an integer between 0 and 60000 (milliseconds; got ${JSON.stringify(raw ?? null)})`);
        } else {
          flags.interval = n;
        }
        break;
      }
      default:
        errors.push(a.startsWith("-") ? `unknown flag: ${a}` : `unexpected argument: ${a}`);
    }
  }
  if (sawBurst && !sawInterval) errors.push("--burst requires --interval <ms>");
  if (sawInterval && !sawBurst) errors.push("--interval requires --burst <N> (device shot only)");
  if (sawBurst && subcommand !== null && subcommand !== "shot") {
    errors.push(`--burst/--interval are only supported for 'device shot' (got subcommand '${subcommand}')`);
  }
  return { subcommand, flags, errors };
}
