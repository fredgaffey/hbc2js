// cli-heads: device
import { main as runDeviceMain } from "../../device/device.ts";

/** `hbc2js device`: the adapter that writes src/device's pure result (design split-cli-device.md §3). */
export function runDevice(argv: readonly string[]): number {
  const { exitCode, stdout, stderr } = runDeviceMain(argv);
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  return exitCode;
}
