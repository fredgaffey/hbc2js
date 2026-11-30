#!/usr/bin/env node
// Regenerates src/export/peer-ranges.json: for package families whose members
// declare each other as peers (@react-navigation/*, @react-native-firebase/*),
// which in-family peer ranges each version declares. One row per contiguous
// run of stable versions sharing the same in-family peer map: [the LAST
// version of the run, {peer: range}]; a range equal to the version itself
// (@react-native-firebase/* pin app at exactly their own version) is "$self". `hbc2js export` uses it to raise a
// signature-matched sibling that cannot install beside another (corpus
// a19/a22: @react-navigation/native 7.0.0 beside @react-navigation/stack
// 7.10.24, whose peer is native ^7.3.18 -> npm ERESOLVE).
//
// Source: the public npm registry packuments (`https://registry.npmjs.org/<pkg>`),
// i.e. what `npm view <pkg> versions peerDependencies --json` reads.
// Usage: node tools/gen-peer-ranges.mjs        (needs network, Node >= 22.18)
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAV = ["native", "core", "routers", "elements", "stack", "native-stack", "bottom-tabs", "drawer", "material-top-tabs", "material-bottom-tabs"];
const FIREBASE = ["app", "analytics", "auth", "crashlytics", "firestore", "messaging", "remote-config", "database", "storage", "functions", "dynamic-links", "in-app-messaging", "perf", "installations", "app-check"];
const names = [...NAV.map((n) => `@react-navigation/${n}`), ...FIREBASE.map((n) => `@react-native-firebase/${n}`)].sort();
const family = new Set(names);

const STABLE = /^\d+\.\d+\.\d+$/;
const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

async function packument(name) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`);
    if (res.status === 404) return null;
    if (res.ok) return res.json();
  }
  throw new Error(`fetch ${name} failed`);
}

const packages = {};
for (const name of names) {
  const doc = await packument(name);
  if (doc === null) continue;
  const rows = [];
  let prevKey = null;
  for (const v of Object.keys(doc.versions).filter((x) => STABLE.test(x)).sort(cmp)) {
    const peers = Object.fromEntries(Object.entries(doc.versions[v].peerDependencies ?? {}).filter(([p]) => family.has(p)).map(([p, r]) => [p, r === v ? "$self" : r]).sort(([a], [b]) => (a < b ? -1 : 1)));
    const key = JSON.stringify(peers);
    if (key === prevKey) rows[rows.length - 1][0] = v;
    else rows.push([v, peers]);
    prevKey = key;
  }
  packages[name] = rows;
}
const body = JSON.stringify(packages);
const out = { generatedOn: new Date().toISOString().slice(0, 10), source: "registry.npmjs.org packuments (peerDependencies, in-family peers only)", sha256: createHash("sha256").update(body).digest("hex"), packages };
const dest = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "export", "peer-ranges.json");
const lines = Object.entries(packages).map(([k, v]) => ` ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
writeFileSync(dest, `{"generatedOn": ${JSON.stringify(out.generatedOn)}, "source": ${JSON.stringify(out.source)}, "sha256": ${JSON.stringify(out.sha256)}, "packages": {\n${lines.join(",\n")}\n}}\n`);
console.log(`wrote ${dest}`);
