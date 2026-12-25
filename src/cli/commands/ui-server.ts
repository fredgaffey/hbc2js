// cli-heads: ui-server
import { AI_FLAG, aiRefusal } from "../../readability/backends.ts";
import { startUiServer } from "../../ui-server/server.ts";
import { USAGE } from "../usage.ts";
import { flagValue } from "../shared/args.ts";

/** `hbc2js ui-server <projectDir> [--port N] [--hbc <bundle.hbc>]` — spec
 *  22 §1/§3: starts the localhost-only JSON server over `src/ui-server/`
 *  and blocks forever (Ctrl-C / SIGTERM to stop), same shape `gate`/`sweep`
 *  give an async subcommand its own exit-code promise. */
export async function runUiServer(argv: readonly string[]): Promise<number> {
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write(USAGE);
    return argv.includes("--help") ? 0 : 2;
  }
  const portRaw = flagValue(argv, "--port");
  let port: number | undefined;
  if (portRaw !== undefined) {
    port = Number(portRaw);
    if (!Number.isInteger(port)) {
      process.stderr.write(`hbc2js ui-server: --port must be an integer, got ${portRaw}\n`);
      return 2;
    }
  }
  const hbc = flagValue(argv, "--hbc");
  // spec 23 §2: the server-owned worker pool is ON by default (the shipped
  // backend is offline and deterministic); `--workers off` runs the plain
  // spec-22 server, and the /api/jobs family then answers 503.
  const workersRaw = flagValue(argv, "--workers");
  if (workersRaw !== undefined && workersRaw !== "on" && workersRaw !== "off") {
    process.stderr.write(`hbc2js ui-server: --workers takes on|off, got ${workersRaw}\n`);
    return 2;
  }
  const workers = workersRaw !== "off";
  // docs/UI.md "Cold start": the whole-bundle live-frame analysis is
  // prewarmed right after `listen` by default; `--no-prewarm` skips it
  // (tests use this so a fixture's tiny bundle never warms unasked-for work).
  const prewarm = !argv.includes("--no-prewarm");
  // Spec 26 L2: `--no-auth` is the e2e rigs' mode (never leaves loopback,
  // mints its own throwaway project per run); `--origin` narrows CORS to
  // one exact origin when a caller knows the paired SPA's origin up front.
  const noAuth = argv.includes("--no-auth");
  const origin = flagValue(argv, "--origin");
  // Spec 28 landing 4d: the readability routes' own backend choice, distinct
  // from the spec-23 worker pool's `HBC2JS_LLM_BACKEND` routing (`server.ts`'s
  // `buildUiBackend`) -- `resolveBackendId` still applies the same env
  // fallback when this flag is omitted.
  const llmBackend = flagValue(argv, "--llm-backend");
  const ai = argv.includes(AI_FLAG);
  const refusal = aiRefusal(llmBackend, process.env, ai);
  if (refusal !== undefined) {
    process.stderr.write(`hbc2js ui-server: ${refusal}\n`);
    return 2;
  }
  try {
    const handle = await startUiServer({
      projectDir,
      workers,
      ...(hbc !== undefined ? { hbc } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(prewarm ? {} : { prewarm: false }),
      ...(noAuth ? { noAuth: true } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(llmBackend !== undefined ? { llmBackend } : {}),
      ...(ai ? { ai: true } : {}),
    });
    // Spec 26 L2: "print it in the launch URL" — the SPA lifts `?token=`
    // from `location` into `sessionStorage` on first load (ui/src/api.ts)
    // and sends it back as `Authorization: Bearer` from then on.
    const launchUrl = `http://${handle.host}:${handle.port}/${handle.token !== undefined ? `?token=${handle.token}` : ""}`;
    process.stdout.write(`hbc2js ui-server: listening on ${launchUrl} (project ${projectDir}, workers ${workers ? "on" : "off"})\n`);
    await new Promise<void>(() => {}); // serve forever; Ctrl-C/SIGTERM stops it (no --detach in this MVP, spec 22 §1)
    return 0;
  } catch (e) {
    process.stderr.write(`hbc2js ui-server: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
