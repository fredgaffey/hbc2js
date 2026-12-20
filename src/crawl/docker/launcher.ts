// Pure `docker run` argv builder for the crawler container (T14, spec-ui-crawler §7.7/§8).
// The only I/O is read-only fs inspection of the two staged dirs (realpath/lstat); it never runs docker.
// Isolation rules: fixed hardening flags, exactly two mounts (/in ro, /out rw), image pinned by digest,
// offline modes forced to `--network none`, PASS-THROUGH needs the hard flag and an explicit network.
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";

export type CrawlMode = "mock-all" | "replay" | "pass-through";

export interface Limits {
  memory?: string; // e.g. "6g"
  cpus?: number;
  pids?: number;
}

export type PassThroughNetwork =
  | { kind: "internal"; name: string } // compose network with `internal: true` (self-hosted)
  | { kind: "bridge" }; // third-party: the in-code allowlist is the only guard

export interface LaunchSpec {
  mode: CrawlMode;
  inDir: string;
  outDir: string;
  /** Image reference, must be `name@sha256:<64 hex>`. */
  image: string;
  limits?: Limits;
  /** Arguments passed to the image entrypoint. */
  command?: string[];
  /** pass-through only: the hard `--i-accept-data-loss` flag was given. */
  acceptDataLoss?: boolean;
  /** pass-through only: a session script is supplied (AS-1). */
  script?: boolean;
  /** pass-through only: which network to join. Ignored (never honoured) in offline modes. */
  network?: PassThroughNetwork;
}

const IMAGE_RE = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const NET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const RESERVED_NETS = new Set(["host", "none", "bridge", "default", "container"]);
const SAFE_PATH_RE = /^[A-Za-z0-9_@%+=.\-/ ~]+$/;
const FORBIDDEN_PREFIXES = ["/var/run", "/private/var/run", "/run", "/etc", "/proc", "/sys", "/dev", "/root"];

function checkImage(image: string): void {
  if (typeof image !== "string" || !IMAGE_RE.test(image)) {
    throw new Error(`image must be pinned by digest (name@sha256:<64 hex>), got ${JSON.stringify(image)}`);
  }
}

function checkLimits(l: Limits | undefined): { memory: string; cpus: string; pids: string } {
  const memory = l?.memory ?? "6g";
  const cpus = l?.cpus ?? 2;
  const pids = l?.pids ?? 256;
  if (!/^[1-9]\d{0,3}[mg]$/.test(memory)) throw new Error(`invalid memory limit ${JSON.stringify(memory)}`);
  if (!(typeof cpus === "number" && Number.isFinite(cpus) && cpus > 0 && cpus <= 16)) throw new Error(`invalid cpus limit ${cpus}`);
  if (!(Number.isInteger(pids) && pids >= 1 && pids <= 1024)) throw new Error(`invalid pids limit ${pids}`);
  return { memory, cpus: String(cpus), pids: String(pids) };
}

function stagedDir(label: string, p: string): string {
  if (typeof p !== "string" || p === "") throw new Error(`${label}: path required`);
  if (!isAbsolute(p)) throw new Error(`${label}: path must be absolute: ${p}`);
  if (p.split(/[\\/]+/).includes("..")) throw new Error(`${label}: path traversal (..) rejected: ${p}`);
  if (p.includes("docker.sock")) throw new Error(`${label}: the Docker socket is forbidden: ${p}`);
  const n = resolve(p);
  if (n === sep) throw new Error(`${label}: forbidden mount of /`);
  for (const f of FORBIDDEN_PREFIXES) {
    if (n === f || n.startsWith(f + "/")) throw new Error(`${label}: forbidden mount ${n}`);
  }
  let home: string | undefined;
  try {
    home = realpathSync(homedir());
  } catch {
    home = homedir();
  }
  for (const h of new Set([homedir(), home])) {
    if (h && (n === h || h.startsWith(n + "/"))) throw new Error(`${label}: forbidden mount of $HOME or an ancestor: ${n}`);
  }
  if (!SAFE_PATH_RE.test(n)) throw new Error(`${label}: invalid character in path (colon/comma/etc. can inject mount options): ${n}`);
  let st;
  try {
    st = lstatSync(n);
  } catch {
    throw new Error(`${label}: directory does not exist: ${n}`);
  }
  if (st.isSymbolicLink()) throw new Error(`${label}: symlinked staged dir rejected: ${n}`);
  if (!st.isDirectory()) throw new Error(`${label}: not a directory: ${n}`);
  if (realpathSync(n) !== n) throw new Error(`${label}: path crosses a symlink (realpath differs): ${n}`);
  return n;
}

export function buildDockerArgv(spec: LaunchSpec): string[] {
  const mode = spec.mode;
  if (mode !== "mock-all" && mode !== "replay" && mode !== "pass-through") {
    throw new Error(`unknown mode ${JSON.stringify(mode)}`);
  }
  checkImage(spec.image);
  const lim = checkLimits(spec.limits);
  const inDir = stagedDir("inDir", spec.inDir);
  const outDir = stagedDir("outDir", spec.outDir);
  if (inDir === outDir || inDir.startsWith(outDir + "/") || outDir.startsWith(inDir + "/")) {
    throw new Error("inDir and outDir must be distinct and not nested");
  }

  let network: string;
  if (mode === "pass-through") {
    if (spec.acceptDataLoss !== true) throw new Error("pass-through requires --i-accept-data-loss");
    if (spec.script !== true) throw new Error("pass-through requires a session --script");
    const n = spec.network;
    if (!n) throw new Error("pass-through requires an explicit network");
    if (n.kind === "bridge") network = "bridge";
    else if (n.kind === "internal" && typeof n.name === "string" && NET_NAME_RE.test(n.name) && !RESERVED_NETS.has(n.name)) network = n.name;
    else throw new Error(`invalid pass-through network ${JSON.stringify(n)}`);
  } else {
    network = "none"; // MOCK-ALL and REPLAY: no network path at all
  }

  return [
    "docker", "run", "--rm", "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", lim.pids,
    "--memory", lim.memory,
    "--cpus", lim.cpus,
    "--user", "10001:10001",
    "--network", network,
    "-v", `${inDir}:/in:ro`,
    "-v", `${outDir}:/out:rw`,
    spec.image,
    ...(spec.command ?? []),
  ];
}
