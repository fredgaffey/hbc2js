import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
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
  assert.ok(!a.some((x) => x === "--privileged" || x.startsWith("--device") || x === "--pid" || x === "--volumes-from"));
});

test("forbidden mount: docker socket rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: "/var/run/docker.sock" })), /docker|absolute|directory|forbidden/i);
  assert.throws(() => buildDockerArgv(base({ outDir: "/var/run" })), /forbidden|docker/i);
});

test("forbidden mount: $HOME and its ancestors rejected, / rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: realpathSync(homedir()) })), /home|forbidden/i);
  assert.throws(() => buildDockerArgv(base({ outDir: "/" })), /forbidden|home/i);
  // $HOME's parent (/Users on macOS, /home on Linux), not a hard-coded macOS path.
  assert.throws(() => buildDockerArgv(base({ outDir: dirname(realpathSync(homedir())) })), /home|forbidden/i);
});

test("path traversal rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: `${inDir}/../in` })), /traversal|\.\./i);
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

// ---- mutation-testing additions (each pins a hole found by manual mutation of launcher.ts) ----
test("reserved network names rejected for internal networks", () => {
  for (const name of ["host", "none", "bridge", "default", "container"]) {
    assert.throws(() => buildDockerArgv(passThrough({ network: { kind: "internal", name } })), /network/i, name);
  }
  assert.throws(() => buildDockerArgv(passThrough({ network: { kind: "internal" } })), /network/i);
  assert.throws(() => buildDockerArgv(passThrough({ network: { kind: "internal", name: 5 } })), /network/i);
});

test("image digest must be exactly 64 lowercase hex", () => {
  for (const hex of ["ab".repeat(31) + "a", "ab".repeat(32) + "a", "AB".repeat(32)]) {
    assert.throws(() => buildDockerArgv(base({ image: `hbc2js-vm@sha256:${hex}` })), /digest|image/i, hex);
  }
});

test("docker.sock anywhere in a path is rejected", () => {
  assert.throws(() => buildDockerArgv(base({ inDir: join(root, "docker.sock") })), /docker socket/i);
  assert.throws(() => buildDockerArgv(base({ outDir: join(root, "x-docker.sock-y") })), /docker socket/i);
});

test("forbidden system prefixes rejected (exact and below), before existence is checked", () => {
  for (const f of ["/var/run", "/private/var/run", "/run", "/etc", "/proc", "/sys", "/dev", "/root"]) {
    assert.throws(() => buildDockerArgv(base({ inDir: f })), /forbidden mount/i, f);
    assert.throws(() => buildDockerArgv(base({ outDir: `${f}/hbc2js-nope` })), /forbidden mount/i, f + "/x");
  }
});

test("colon and comma in a path are each rejected on their own", () => {
  for (const [n, re] of [["c:d", /character/i], ["e,f", /character/i], ["g=h,ro", /character/i]] as const) {
    const d = join(root, n);
    mkdirSync(d);
    assert.throws(() => buildDockerArgv(base({ inDir: d })), re, n);
  }
});

test("staged dir nested inside out is rejected too (both directions)", () => {
  const o = join(root, "outer");
  const i = join(o, "inner");
  mkdirSync(o);
  mkdirSync(i);
  assert.throws(() => buildDockerArgv(base({ inDir: i, outDir: o })), /distinct|nested/i);
  assert.throws(() => buildDockerArgv(base({ inDir: o, outDir: i })), /distinct|nested/i);
});

test("a path crossing a symlinked parent is rejected (realpath differs)", () => {
  const real = join(root, "realparent");
  mkdirSync(join(real, "leaf"), { recursive: true });
  const lp = join(root, "linkparent");
  symlinkSync(real, lp);
  assert.throws(() => buildDockerArgv(base({ inDir: join(lp, "leaf") })), /symlink|realpath/i);
});

test("a regular file is not a staged directory", () => {
  const f = join(root, "afile");
  writeFileSync(f, "x");
  assert.throws(() => buildDockerArgv(base({ inDir: f })), /not a directory/i);
});

test("HOME given as a symlink: its resolved target is still forbidden", () => {
  const realHome = join(root, "realhome");
  mkdirSync(realHome);
  const linkHome = join(root, "linkhome");
  symlinkSync(realHome, linkHome);
  const saved = process.env.HOME;
  process.env.HOME = linkHome;
  try {
    assert.throws(() => buildDockerArgv(base({ inDir: realHome })), /home|forbidden/i);
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

test("limit boundaries: exact edges accepted, one past rejected", () => {
  const ok = (l: NonNullable<LaunchSpec["limits"]>) => assert.doesNotThrow(() => buildDockerArgv(base({ limits: l })), JSON.stringify(l));
  const bad = (l: NonNullable<LaunchSpec["limits"]>) => assert.throws(() => buildDockerArgv(base({ limits: l })), /limit/i, JSON.stringify(l));
  ok({ cpus: 16 }); bad({ cpus: 17 }); bad({ cpus: 16.5 }); bad({ cpus: -1 }); bad({ cpus: NaN }); bad({ cpus: Infinity });
  ok({ pids: 1 }); ok({ pids: 1024 }); bad({ pids: 1025 }); bad({ pids: 0 }); bad({ pids: 1.5 });
  ok({ memory: "1m" }); ok({ memory: "9999g" }); bad({ memory: "10000m" }); bad({ memory: "0g" }); bad({ memory: "0m" });
  bad({ memory: "6k" }); bad({ memory: "6t" }); bad({ memory: "x6g" }); bad({ memory: "6gx" }); bad({ memory: "06g" }); bad({ memory: "" });
});
