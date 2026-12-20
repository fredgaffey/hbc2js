// tests/gate/crawl/compose-safety.test.ts -- text-level safety checks on the generic self-hosted
// backend compose file (no YAML dependency in package.json, so strict line checks). The stack must
// have no route out, publish nothing, and name no image literally.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const compose = read("tools/docker/compose.selfhosted.yml");
const code = compose.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");

test("compose: every network is internal and at least one exists", () => {
  const m = /^networks:\n((?:[ ]+.*\n?|\n)*)/m.exec(code);
  assert.ok(m, "top-level networks block");
  const names = [...(m[1] ?? "").matchAll(/^ {2}([\w-]+):/gm)].map((x) => x[1]);
  assert.ok(names.length >= 1);
  for (const n of names) {
    const block = new RegExp(`^ {2}${n}:\\n((?: {4}.*\\n)*)`, "m").exec(m[1] ?? "")?.[1] ?? "";
    assert.match(block, /^ {4}internal:\s*true\s*$/m, `network ${n} must be internal: true`);
  }
});

test("compose: no ports, host networking, privileged, docker.sock or HOME mounts", () => {
  assert.doesNotMatch(code, /^\s*ports:/m);
  assert.doesNotMatch(code, /^\s*-?\s*expose:/m);
  assert.doesNotMatch(code, /network_mode/);
  assert.doesNotMatch(code, /privileged/);
  assert.doesNotMatch(code, /docker\.sock/);
  assert.doesNotMatch(code, /\$\{?HOME\b|~\//);
  assert.doesNotMatch(code, /\bhost\b\s*$/m);
});

test("compose: every image is a variable, never a literal name", () => {
  const images = [...code.matchAll(/^\s*image:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(images.length >= 3, "db, backend, vm");
  for (const i of images) assert.match(i ?? "", /^\$\{[A-Z_]+[:?-]/, `image ${i} must be a variable`);
  assert.ok(images.some((i) => i?.startsWith("${DB_IMAGE:?")));
  assert.ok(images.some((i) => i?.startsWith("${BACKEND_IMAGE:?")));
});

test("compose: services take env from TARGET_ENV and the file names no app", () => {
  assert.match(code, /env_file:\s*\$\{TARGET_ENV:\?\}/);
  assert.doesNotMatch(code, /@sha256:|\bimage:\s*[^$\s]/, "no literal image, tag or digest");
});

test("docs require tag@sha256 pinning and describe the local override", () => {
  const readme = read("tools/docker/README.md");
  assert.match(readme, /tag@sha256|<tag>@sha256/);
  assert.match(readme, /compose\.override\.yml/);
  assert.match(readme, /backend\.env/);
  assert.match(readme, /never `?latest/i);
  assert.match(read("tools/docker/backend.env.template"), /@sha256:/);
});
