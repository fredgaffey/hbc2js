// The one import.meta.url anchor of src/cli/**: files shipped with the package (tools/get-hermesc.sh,
// .claude/skills/...) resolve from here, so moving a command file never changes their path.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package root: the directory holding package.json (repo checkout, or the installed package). */
export function packageRoot(): string {
  // src/cli/shared/paths.ts (or dist/cli/shared/paths.js) -> three levels up.
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}
