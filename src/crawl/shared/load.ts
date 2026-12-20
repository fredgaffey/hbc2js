// Node-side loader for the shared crawl core (crawler build plan DD1).
//
// src/crawl/shared/<name>.js files are plain ES5 scripts, each exactly
// `var __hbcCrawl<Name> = (function () { ... })();`, because the same text is embedded in the Hermes
// VM prelude (no imports, no Node APIs). Node evaluates the same text here, in this realm, so the
// objects it returns behave like ordinary Node objects. Types live in the sibling <name>.d.ts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";

const DIR = dirname(fileURLToPath(import.meta.url));
const cache = new Map<string, unknown>();

export function sharedPath(file: string): string {
  return join(DIR, file);
}

/** `state-seed` -> `__hbcCrawlStateSeed` */
export function sharedGlobalName(name: string): string {
  return `__hbcCrawl${name.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("")}`;
}

/** The script text, as embedded in the prelude. */
export function sharedSource(name: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`shared module name: ${name}`);
  return readFileSync(sharedPath(`${name}.js`), "utf8");
}

export function loadShared<T>(name: string): T {
  let api = cache.get(name);
  if (api === undefined) {
    const wrapped = `(function () {\n${sharedSource(name)}\nreturn ${sharedGlobalName(name)};\n})()`;
    api = runInThisContext(wrapped, { filename: sharedPath(`${name}.js`), lineOffset: -1 });
    cache.set(name, api);
    // the prelude shares one global scope; mirror that so modules can use each other (state-hash -> sha256)
    (globalThis as Record<string, unknown>)[sharedGlobalName(name)] = api;
  }
  return api as T;
}
