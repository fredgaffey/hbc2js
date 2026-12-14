import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { buildDockerArgv, type LaunchSpec } from "../../../src/crawl/docker/launcher.ts";

const DIGEST = "sha256:" + "ab".repeat(32);
const IMAGE = `hbc2js-vm@${DIGEST}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "docker-argv-")));
const inDir = join(root, "in");
const outDir = join(root, "out");
mkdirSync(inDir);
mkdirSync(outDir);

const base = (over: Partial<LaunchSpec> = {}): LaunchSpec =>
  ({ mode: "mock-all", inDir, outDir, image: IMAGE, ...over }) as LaunchSpec;
const passThrough = (over: Record<string, unknown> = {}): LaunchSpec =>
  base({ mode: "pass-through", acceptDataLoss: true, script: true, network: { kind: "internal", name: "hbc2js-selfhosted_internal" }, ...over } as Partial<LaunchSpec>);

const has = (argv: string[], ...seq: string[]) =>
  argv.some((_, i) => seq.every((s, j) => argv[i + j] === s));

for (const mode of ["mock-all", "replay"] as const) {
  test(`${mode}: mandatory hardening flags present`, () => {
    const a = buildDockerArgv(base({ mode }));
    assert.equal(a[0], "docker");
    assert.equal(a[1], "run");
    for (const f of ["--rm", "--read-only"]) assert.ok(a.includes(f), f);
    assert.ok(has(a, "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g"));
    assert.ok(has(a, "--cap-drop", "ALL"));
    assert.ok(has(a, "--security-opt", "no-new-privileges"));
    assert.ok(has(a, "--pids-limit", "256"));
    assert.ok(has(a, "--memory", "6g"));
    assert.ok(has(a, "--cpus", "2"));
    assert.ok(has(a, "--user", "10001:10001"));
    assert.ok(has(a, "-v", `${inDir}:/in:ro`));
    assert.ok(has(a, "-v", `${outDir}:/out:rw`));
  });
  test(`${mode}: --network none and no other network`, () => {
    const a = buildDockerArgv(base({ mode }));
    assert.ok(has(a, "--network", "none"));
    assert.equal(a.filter((x) => x === "--network" || x.startsWith("--network=") || x === "--net").length, 1);
  });
  test(`${mode}: ignores any network request (cannot be widened)`, () => {
    const a = buildDockerArgv({ ...base({ mode }), network: { kind: "bridge" } } as unknown as LaunchSpec);
    assert.ok(has(a, "--network", "none"));
    assert.ok(!a.includes("bridge"));
  });
}

test("exactly two mounts, never docker.sock, HOME or secrets", () => {
  const a = buildDockerArgv(base());
  assert.equal(a.filter((x) => x === "-v" || x === "--volume" || x === "--mount").length, 2);
  const joined = a.join(" ");
  assert.ok(!joined.includes("docker.sock"));
  assert.ok(!joined.includes("/secrets"));
  assert.ok(!a.some((x) => x === "--privileged" || x.startsWith("--device") || x.startsWith("--pid") || x === "--volumes-from"));
});

test("forbidden mount: docker socket rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: "/var/run/docker.sock" })), /docker|absolute|directory|forbidden/i);
  assert.throws(() => buildDockerArgv(base({ outDir: "/var/run" })), /forbidden|docker/i);
});

test("forbidden mount: $HOME and its ancestors rejected, / rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: realpathSync(homedir()) })), /home|forbidden/i);
  assert.throws(() => buildDockerArgv(base({ outDir: "/" })), /forbidden|home/i);
  assert.throws(() => buildDockerArgv(base({ outDir: "/Users" })), /home|forbidden/i);
});

test("path traversal rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: join(inDir, "..", "in") })), /traversal|\.\./i);
  assert.throws(() => buildDockerArgv(base({ inDir: `${inDir}/../../etc` })), /traversal|\.\./i);
});

test("relative, missing and mount-option-injecting paths rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: "relative/in" })), /absolute/i);
  assert.throws(() => buildDockerArgv(base({ inDir: join(root, "nope") })), /exist|directory/i);
  const evil = join(root, "a:b,rw");
  mkdirSync(evil);
  assert.throws(() => buildDockerArgv(base({ inDir: evil })), /character|colon|invalid/i);
});

test("symlinked staged dir rejected", () => {
  const link = join(root, "link-to-in");
  symlinkSync(inDir, link);
  assert.throws(() => buildDockerArgv(base({ inDir: link })), /symlink/i);
  const link2 = join(root, "link-to-out");
  symlinkSync(outDir, link2);
  assert.throws(() => buildDockerArgv(base({ outDir: link2 })), /symlink/i);
});

test("in and out must be distinct and not nested", () => {
  assert.throws(() => buildDockerArgv(base({ outDir: inDir })), /distinct|nested/i);
  const nested = join(inDir, "sub");
  mkdirSync(nested);
  assert.throws(() => buildDockerArgv(base({ outDir: nested })), /distinct|nested/i);
});

test("unpinned image rejected", () => {
  for (const image of ["hbc2js-vm", "hbc2js-vm:latest", "hbc2js-vm@sha256:abc", `hbc2js-vm@sha512:${"a".repeat(64)}`, `-evil@${DIGEST}`, `a b@${DIGEST}`, ""]) {
    assert.throws(() => buildDockerArgv(base({ image })), /digest|image/i, image);
  }
  assert.doesNotThrow(() => buildDockerArgv(base({ image: `registry.local:5000/team/hbc2js-vm:1@${DIGEST}` })));
});

test("pass-through: hard flag required", () => {
  assert.throws(() => buildDockerArgv(passThrough({ acceptDataLoss: false })), /i-accept-data-loss/);
  assert.throws(() => buildDockerArgv(passThrough({ acceptDataLoss: undefined })), /i-accept-data-loss/);
});

test("pass-through: script required (AS-1)", () => {
  assert.throws(() => buildDockerArgv(passThrough({ script: false })), /script/i);
});

test("pass-through: network is explicit; never none-by-default, never host", () => {
  assert.throws(() => buildDockerArgv(passThrough({ network: undefined })), /network/i);
  assert.throws(() => buildDockerArgv(passThrough({ network: { kind: "internal", name: "host" } })), /network/i);
  assert.throws(() => buildDockerArgv(passThrough({ network: { kind: "internal", name: "--x" } })), /network/i);
  const a = buildDockerArgv(passThrough());
  assert.ok(has(a, "--network", "hbc2js-selfhosted_internal"));
  const b = buildDockerArgv(passThrough({ network: { kind: "bridge" } }));
  assert.ok(has(b, "--network", "bridge"));
});

test("mock-all/replay do not require the hard flag", () => {
  assert.doesNotThrow(() => buildDockerArgv(base({ mode: "mock-all" })));
  assert.doesNotThrow(() => buildDockerArgv(base({ mode: "replay" })));
});

test("limit overrides are validated", () => {
  assert.throws(() => buildDockerArgv(base({ limits: { memory: "6g --privileged" } })), /limit|memory/i);
  assert.throws(() => buildDockerArgv(base({ limits: { cpus: 0 } })), /limit|cpus/i);
  assert.throws(() => buildDockerArgv(base({ limits: { pids: 100000 } })), /limit|pids/i);
  const a = buildDockerArgv(base({ limits: { memory: "8g", cpus: 4, pids: 512 } }));
  assert.ok(has(a, "--memory", "8g") && has(a, "--cpus", "4") && has(a, "--pids-limit", "512"));
});

test("unknown mode rejected", () => {
  assert.throws(() => buildDockerArgv(base({ mode: "record" as never })), /mode/i);
});

const norm = (a: string[]) => a.map((x) => x.split(root).join("<root>"));
test("snapshot: mock-all argv", () => {
  assert.deepEqual(norm(buildDockerArgv(base({ command: ["crawl"] }))), [
    "docker", "run", "--rm", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
    "--memory", "6g", "--cpus", "2", "--user", "10001:10001", "--network", "none",
    "-v", "<root>/in:/in:ro", "-v", "<root>/out:/out:rw", IMAGE, "crawl",
  ]);
});
test("snapshot: replay argv", () => {
  assert.deepEqual(norm(buildDockerArgv(base({ mode: "replay" }))), [
    "docker", "run", "--rm", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
    "--memory", "6g", "--cpus", "2", "--user", "10001:10001", "--network", "none",
    "-v", "<root>/in:/in:ro", "-v", "<root>/out:/out:rw", IMAGE,
  ]);
});
test("snapshot: pass-through argv", () => {
  assert.deepEqual(norm(buildDockerArgv(passThrough())), [
    "docker", "run", "--rm", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
    "--memory", "6g", "--cpus", "2", "--user", "10001:10001", "--network", "hbc2js-selfhosted_internal",
    "-v", "<root>/in:/in:ro", "-v", "<root>/out:/out:rw", IMAGE,
  ]);
});
