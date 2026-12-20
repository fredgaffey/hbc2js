// cli-heads: setup-vm
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { userVmDir } from "../../harness/hermes-vm.ts";
import { packageRoot } from "../shared/paths.ts";

export function runSetupVm(argv: readonly string[]): number {
  const SETUP_USAGE = `hbc2js setup-vm [84|94|96|98|99|all]

Fetch a prebuilt Hermes VM (and hermesc) with a pinned 'npm pack' of the same
packages tools/get-hermesc.sh uses (npm verifies the tarball integrity). Needed
by 'equiv --boot'. Installs to ${userVmDir()} (override: XDG_CACHE_HOME).
Explicit only: hbc2js never downloads anything on its own. Default version: 96.
A prebuilt VM exists only for v84 and v96 (v96: facebook/hermes v0.13.0 release,
sha256-pinned, macOS and Linux x64); for 94/98/99 it installs hermesc and says
so. 'equiv --boot' runs source mode under any VM, so v96 serves every app.
Same-version VMs for the others: tools/build-hermes-vm.sh <version>.
`;
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(SETUP_USAGE);
    return 0;
  }
  const version = argv.find((a) => !a.startsWith("-")) ?? "96";
  if (!["84", "94", "96", "98", "99", "all"].includes(version)) {
    process.stderr.write(`hbc2js setup-vm: unknown version ${version}\n${SETUP_USAGE}`);
    return 2;
  }
  const script = join(packageRoot(), "tools", "get-hermesc.sh");
  if (!existsSync(script)) {
    process.stderr.write(`hbc2js setup-vm: ${script} is missing from this install\n`);
    return 3;
  }
  const r = spawnSync("bash", [script, version], { stdio: "inherit", env: { ...process.env, HERMESC_OUT_DIR: userVmDir() } });
  return r.status ?? 3;
}
