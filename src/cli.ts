#!/usr/bin/env node
// Entry shim. The CLI lives in src/cli/ (docs/specs/00-project-skeleton.md §6.3: src/cli.ts and src/cli/**).
import { main } from "./cli/index.ts";
main();
