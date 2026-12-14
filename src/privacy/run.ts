// src/privacy/run.ts — I/O for `hbc2js privacy-report`: read the APK or
// bundle, one decode pass for string uses, optional offline `deps` for module
// ownership, then buildPrivacyReport. Never touches the network.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { analyzeApk, extractHermesBundlesFromApk } from "../deps/apk.ts";
import { runDeps } from "../deps/index.ts";
import { findStringUses } from "../machine.ts";
import { parseHbc } from "../parse/module.ts";
import { buildPrivacyReport, urlsIn } from "./report.ts";
import type { ApkFacts, KnownPackage, PrivacyReport } from "./report.ts";
import { allNativeModuleStrings, identifierSignature } from "./signatures.ts";

export interface PrivacyRunOptions {
  readonly deps?: boolean;
  readonly onProgress?: (msg: string) => void;
}

export async function runPrivacyReport(input: string, opts: PrivacyRunOptions = {}): Promise<PrivacyReport> {
  const progress = opts.onProgress ?? (() => {});
  const notes: string[] = [];
  let bytes: Uint8Array;
  let apk: ApkFacts | null = null;
  let bundlePath = input;
  if (extname(input).toLowerCase() === ".apk") {
    progress("reading the APK");
    const bundles = extractHermesBundlesFromApk(input).sort((a, b) => b.bytes.length - a.bytes.length);
    if (bundles.length === 0) throw new Error(`${input}: no Hermes bytecode bundle found (plain-JS bundles are not supported)`);
    const main = bundles[0]!;
    bytes = main.bytes;
    const ev = analyzeApk(input);
    notes.push(...ev.notes);
    apk = { packageName: ev.packageName, permissions: ev.permissions, nativeLibs: ev.nativeLibs, manifestSource: ev.usedAapt ? "aapt" : "heuristic", bundleEntry: main.entryPath, otherBundles: bundles.slice(1).map((b) => b.entryPath) };
    if (bundles.length > 1) notes.push(`only the largest Hermes bundle (${main.entryPath}) was analysed; run privacy-report on the others after extracting them`);
    bundlePath = `app/${main.entryPath}`;
    notes.push(`commands below assume: unzip -o ${input} ${main.entryPath} -d app`);
  } else {
    bytes = readFileSync(input);
  }

  progress("decoding the bytecode");
  const mod = parseHbc(bytes);
  const nativeNames = allNativeModuleStrings();
  const { rows, undecodable, moduleCount } = findStringUses(mod, (s) => nativeNames.has(s) || identifierSignature(s) !== undefined || urlsIn(s).length > 0);

  let ownerOfModule: Map<number, string> | null = null;
  let packages: KnownPackage[] | null = null;
  let rn: { v: string | null; src: string | null } = { v: null, src: null };
  if (opts.deps !== false) {
    progress("identifying npm packages (hbc2js deps, offline)");
    const dir = mkdtempSync(join(tmpdir(), "hbc2js-privacy-"));
    try {
      const tmp = join(dir, "bundle.hbc");
      writeFileSync(tmp, bytes);
      const { report } = await runDeps(tmp, { offline: true, skipClassification: true });
      ownerOfModule = new Map(report.moduleOwnership.filter((o) => o.localModuleId !== null).map((o) => [o.localModuleId as number, `${o.package}@${o.version}`]));
      packages = [
        ...report.confirmedDeps.map((d) => ({ name: d.package, version: d.version, how: "signature-match" as const })),
        ...report.guessedDeps.map((d) => ({ name: d.package, version: d.version, how: "guess" as const, evidence: d.evidence })),
        ...report.hintedDeps.map((d) => ({ name: d.package, version: d.version, how: "hint" as const, evidence: d.evidence })),
      ];
      rn = { v: report.reactNativeVersion, src: report.reactNativeVersionSource ?? null };
    } catch (e) {
      notes.push(`package identification failed, module owners not shown: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  progress("building the report");
  return buildPrivacyReport({
    input: basename(input) === input ? input : input,
    bundlePath,
    facts: { hbcVersion: mod.header.version, functions: mod.functions.length, strings: mod.strings.count, modules: moduleCount, undecodable, reactNativeVersion: rn.v, reactNativeVersionSource: rn.src },
    hits: rows,
    ownerOfModule,
    packages,
    apk,
    notes,
  });
}
