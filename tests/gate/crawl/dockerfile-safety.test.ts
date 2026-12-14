import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const dockerDir = join(import.meta.dirname, "..", "..", "..", "tools", "docker");
const dockerfilePath = join(dockerDir, "hbc2js-vm.Dockerfile");
const dockerfile = readFileSync(dockerfilePath, "utf8");
const lines = dockerfile.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

test("every FROM is name@sha256 (placeholder or 64-hex)", () => {
  const froms = lines.filter((l) => /^FROM\s/i.test(l));
  assert.equal(froms.length, 2);
  for (const f of froms) assert.match(f, /^FROM\s+[\w./:-]+@sha256:(<pin>|[0-9a-f]{64})(\s+AS\s+\w+)?$/i, f);
});

test("final stage runs as 10001:10001 with exec-form entrypoint", () => {
  const last = lines.map((l, i) => [l, i] as const).filter(([l]) => /^FROM\s/i.test(l)).pop()![1];
  const finalStage = lines.slice(last);
  assert.ok(finalStage.includes("USER 10001:10001"));
  const ep = finalStage.filter((l) => /^ENTRYPOINT\s/.test(l));
  assert.equal(ep.length, 1);
  assert.match(ep[0]!, /^ENTRYPOINT\s+\[".*"\]$/);
  assert.doesNotThrow(() => JSON.parse(ep[0]!.replace(/^ENTRYPOINT\s+/, "")));
});

test("no remote ADD, no curl|sh, no secret-like ENV/ARG", () => {
  assert.ok(!lines.some((l) => /^ADD\s+https?:/i.test(l)));
  assert.ok(!lines.some((l) => /(curl|wget)[^|]*\|\s*(sh|bash)/.test(l)));
  for (const l of lines.filter((l) => /^(ENV|ARG)\s/.test(l))) assert.doesNotMatch(l, /KEY|TOKEN|PASSWORD|SECRET/i, l);
});

test(".dockerignore excludes local/ and .git/ and the other listed paths", () => {
  const ig = readFileSync(join(dockerDir, ".dockerignore"), "utf8").split("\n").map((l) => l.trim());
  for (const p of ["local/", ".git/", "tests/", "node_modules/", "tools/hermes-vm/", "dist/"]) assert.ok(ig.includes(p), p);
});

function setup(dockerfileText: string) {
  const dir = mkdtempSync(join(tmpdir(), "vm-image-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "argv.log");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in *imagetools*) echo sha256:${"cd".repeat(32)};; esac\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const df = join(dir, "Dockerfile");
  writeFileSync(df, dockerfileText);
  const run = (...args: string[]) =>
    spawnSync("bash", [join(dockerDir, "build-vm-image.sh"), ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, VM_DOCKERFILE: df },
    });
  return { run, log, df };
}
const calls = (log: string) => { try { return readFileSync(log, "utf8"); } catch { return ""; } };

test("build script refuses an unresolved <pin> and never calls docker", () => {
  const s = setup(dockerfile);
  assert.match(dockerfile, /<pin>/, "checked-in Dockerfile still carries placeholders");
  const r = s.run("--arch", "arm64");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /<pin>/);
  assert.equal(calls(s.log), "");
});

test("--pin resolves digests via buildx imagetools and rewrites; build then proceeds", () => {
  const s = setup(dockerfile);
  const p = s.run("--pin");
  assert.equal(p.status, 0, p.stderr);
  assert.match(calls(s.log), /buildx imagetools inspect debian:bookworm-slim/);
  assert.match(calls(s.log), /buildx imagetools inspect node:22\.18-bookworm-slim/);
  const out = readFileSync(s.df, "utf8");
  assert.ok(!out.includes("<pin>"));
  assert.equal((out.match(/@sha256:(cd){32}/g) ?? []).length, 2);
  const b = s.run("--arch", "amd64");
  assert.equal(b.status, 0, b.stderr);
  assert.match(calls(s.log), /build .*--platform linux\/amd64/);
});
