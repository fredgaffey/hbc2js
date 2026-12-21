// The CLI body: main(), help pre-dispatch and the command if-chain. Entry: src/cli.ts.
// docs/specs/00-project-skeleton.md §6.3 — src/cli.ts and src/cli/** are the only places in the
// codebase allowed to touch stdout/stderr or call process.exit.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import { VERSION } from "../version.ts";
import { runFindString, runModules, versionEvidence, versionReply } from "../machine.ts";
import { decompile, decompileFunction, prepareModule } from "../decompile.ts";
import { analyseModule } from "../cfg/index.ts";
import { NameService, OverlayStore, bindingKey, regId, shortForm } from "../name-overlay/index.ts";
import type { Confidence, NameRecord, Source } from "../name-overlay/index.ts";
import { describePasses } from "../passes/index.ts";
import { splitProject } from "../split/index.ts";
import { writeSplitResult } from "../split/write.ts";
import { renderModuleReadable } from "../split/render-module.ts";
import type { ReadableTier } from "../split/render-module.ts";
import type { ModulesIndex } from "../artifact/schema.ts";
import { writeArtifact } from "../artifact/write.ts";
import { ArtifactService } from "../artifact/service.ts";
import { listNameable, contextSites } from "../artifact/frame-queries.ts";
import { rawFrameBodies } from "../name-overlay/frames.ts";
import type { Stmt } from "../emit/ast.ts";
import { bindingHints } from "../readability/binding-hints.ts";
import { runNamePass, namedCount } from "../readability/name-pass.ts";
import { runAdversarialRecheck } from "../readability/evaluate.ts";
import { runReadabilityAgent, AgentDriverError } from "../readability/agent-driver.ts";
import { gateRewrite, rewriteSidecar } from "../readability/rewrite.ts";
import type { RewriteProposal } from "../readability/types.ts";
import { computeSrcScope } from "../readability/scope.ts";
import type { NamePassTarget } from "../readability/name-pass.ts";
import { ProjectService } from "../project/service.ts";
import type { AnnotationRow } from "../project/service.ts";
import type { EvidenceRef, FindingStatus, Provenance, Severity, Tag } from "../project/schema.ts";
import type { ResolvedFinding } from "../project/findings.ts";
import { SecretsService } from "../secrets/service.ts";
import { BOOT_HEAP_BYTES_PER_BUNDLE_BYTE, DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, maybeReexecForHeap, SCOPED_HEAP_BASE_BYTES, SCOPED_HEAP_BYTES_PER_BUNDLE_BYTE } from "../util/heap-reexec.ts";
import { runPrivacyReportCmd } from "./commands/privacy-report.ts";
import { acquireHeavySlot } from "../util/heavy-lock.ts";
import type { Tier as SecretTier } from "../secrets/patterns.ts";
import { COMMAND_HELP, USAGE, shortUsage } from "./usage.ts";
import { fail } from "./shared/io.ts";
import { flagValue } from "./shared/args.ts";
import { truncationLine } from "./shared/text.ts";
import { buildAnalysis, defaultStorePath, llmFillBackend } from "./shared/naming.ts";
import { runCheckBundleCmd } from "./commands/check-bundle.ts";
import { runSizeDiffCmd } from "./commands/sizediff.ts";
import { runSeamsCmd } from "./commands/seams.ts";
import { runTracePropCmd } from "./commands/trace-prop.ts";
import { runScreensCmd } from "./commands/screens.ts";
import { runActionsCmd } from "./commands/actions.ts";
import { runSegregateCmd } from "./commands/segregate.ts";
import { runSetupVm } from "./commands/setup-vm.ts";
import { runCacheCmd } from "./commands/cache.ts";
import { runHelpCmd } from "./commands/help.ts";
import { runFindCallers } from "./commands/find-callers.ts";
import { runDevice } from "./commands/device.ts";
import { parseArgs, runInfo } from "./commands/info.ts";
import { runDisasm } from "./commands/disasm.ts";
import { parseDecompileArgs, runDecompile } from "./commands/decompile.ts";
import { initInput, runInit } from "./commands/init.ts";
import { runUiServer } from "./commands/ui-server.ts";
import { runMcpServer } from "./commands/mcp-server.ts";
import { runHbcproj } from "./commands/hbcproj.ts";
import { parseEquivArgs, runEquiv } from "./commands/equiv.ts";
import { runTierCmd } from "./commands/tier.ts";
import { runDepsCmd } from "./commands/deps.ts";
import { parseExportArgs, runExportCmd } from "./commands/export.ts";

/** The token-minimal record line (spec §10): `{42,7} userInput [med llm gate:passed]`. */
function recordLine(r: NameRecord): string {
  const id = r.id.kind === "reg" ? shortForm(r.id) : `{fn:${r.id.fn}}`;
  return `${id} ${r.name} [${r.confidence} ${r.source} gate:${r.gate}]`;
}

async function runNameOverlay(argv: readonly string[]): Promise<void> {
  const sub = argv[0];
  const rest = argv.slice(1);
  const json = rest.includes("--json");
  const hbc = flagValue(rest, "--hbc");
  const storePath = defaultStorePath(hbc, flagValue(rest, "--store"));

  if (sub === "set") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    const name = rest[2];
    if (!Number.isInteger(fn) || !Number.isInteger(reg) || name === undefined || name.startsWith("-")) {
      fail(ErrorCode.E_USAGE, "name set <fn> <reg> <newName> [--conf ...] [--evidence <s>] [--override] [--hbc <in.hbc>]", 2, json);
    }
    if (hbc === undefined) fail(ErrorCode.E_USAGE, "name set requires --hbc <input.hbc> to run the reuse gate", 2, json);
    const confidence = (flagValue(rest, "--conf") ?? "med") as Confidence;
    const evidence = flagValue(rest, "--evidence") ?? "";
    const source = (flagValue(rest, "--source") ?? "human") as Source;
    const override = rest.includes("--override");
    const store = OverlayStore.load(storePath, hbc);
    const svc = new NameService(await buildAnalysis(hbc), store);
    const outcome = svc.setName(regId(fn, reg), name, { confidence, evidence, source, override });
    if (!outcome.ok) {
      const hint = outcome.overridable ? " (use --override to force)" : "";
      if (json) process.stdout.write(JSON.stringify({ ok: false, id: { fn, reg }, name, reason: outcome.reason, overridable: outcome.overridable }) + "\n");
      else process.stderr.write(`refused ${shortForm(regId(fn, reg))} ${name} [${outcome.reason}]${hint}\n`);
      process.exit(3);
    }
    store.save(storePath);
    const r = outcome.result.record;
    if (json) process.stdout.write(JSON.stringify(r) + "\n");
    else process.stdout.write(`named ${shortForm(regId(fn, reg))} → ${r.name} [${r.confidence}, gate:${r.gate}]\n`);
    process.exit(0);
  }

  if (sub === "get") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) fail(ErrorCode.E_USAGE, "name get <fn> <reg>", 2, json);
    const store = OverlayStore.load(storePath, hbc);
    const r = store.getName(regId(fn, reg));
    if (r === null) {
      if (json) process.stdout.write("null\n");
      else process.stdout.write(`${shortForm(regId(fn, reg))} unnamed (r${reg})\n`);
      process.exit(0);
    }
    if (json) process.stdout.write(JSON.stringify(r) + "\n");
    else process.stdout.write(`${recordLine(r)}\n`);
    process.exit(0);
  }

  if (sub === "revert") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) fail(ErrorCode.E_USAGE, "name revert <fn> <reg> [--to <ts>]", 2, json);
    const store = OverlayStore.load(storePath, hbc);
    const to = flagValue(rest, "--to");
    const now = store.revert(regId(fn, reg), to);
    store.save(storePath);
    const target = now === null ? `r${reg}` : now.name;
    if (json) process.stdout.write(JSON.stringify({ id: { fn, reg }, name: now?.name ?? null }) + "\n");
    else process.stdout.write(`reverted ${shortForm(regId(fn, reg))} → ${target}\n`);
    process.exit(0);
  }

  if (sub === "search") {
    const store = OverlayStore.load(storePath, hbc);
    const fnFilter = flagValue(rest, "--fn");
    const results = store.search({
      ...(flagValue(rest, "--conf") !== undefined ? { confidence: flagValue(rest, "--conf") as Confidence } : {}),
      ...(flagValue(rest, "--source") !== undefined ? { source: flagValue(rest, "--source") as Source } : {}),
      ...(flagValue(rest, "--gate") !== undefined ? { gate: flagValue(rest, "--gate") as "passed" | "overridden" } : {}),
      ...(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}),
      ...(flagValue(rest, "--text") !== undefined ? { text: flagValue(rest, "--text")! } : {}),
    });
    if (json) process.stdout.write(JSON.stringify(results) + "\n");
    else for (const r of results) process.stdout.write(`${recordLine(r)}\n`);
    process.exit(0);
  }

  // `name list <fn>` / `name context <fn> <reg>` — P2.1a(b), docs/specs/
  // 10-artifact-format.md §3.1. Live verbs: served from the warm gate/frame
  // computation over the bundle itself, not from the index files (§3.3).
  if (sub === "list") {
    const fn = Number(rest[0]);
    if (!Number.isInteger(fn) || hbc === undefined) fail(ErrorCode.E_USAGE, "name list <fn> --hbc <input.hbc> [--store <path>]", 2, json);
    const frames = rawFrameBodies(await buildAnalysis(hbc));
    const overlayStore = existsSync(storePath) ? OverlayStore.load(storePath, hbc) : undefined;
    const rows = listNameable(frames, fn, overlayStore);
    if (json) process.stdout.write(JSON.stringify(rows) + "\n");
    else for (const r of rows) process.stdout.write(`r${r.reg} uses:${r.uses} role:${r.role} named:${r.named ?? "-"}\n`);
    process.exit(0);
  }
  if (sub === "context") {
    const fn = Number(rest[0]);
    const reg = Number(rest[1]);
    if (!Number.isInteger(fn) || !Number.isInteger(reg) || hbc === undefined) fail(ErrorCode.E_USAGE, "name context <fn> <reg> --hbc <input.hbc> [--store <path>]", 2, json);
    const frames = rawFrameBodies(await buildAnalysis(hbc));
    const CONTEXT_CAP = 40;
    const rows = contextSites(frames, fn, reg);
    const shown = rows.slice(0, CONTEXT_CAP);
    if (json) process.stdout.write(JSON.stringify({ rows: shown, total: rows.length }) + "\n");
    else {
      for (const r of shown) process.stdout.write(`${r}\n`);
      if (rows.length > shown.length) process.stdout.write(`… ${rows.length - shown.length} more; use --all\n`);
    }
    process.exit(0);
  }

  fail(ErrorCode.E_USAGE, "name <set|get|revert|search|list|context|llm-fill> …", 2, json);
}

// ---------------------------------------------------------------------------
// `hbc2js name llm-fill <input.hbc>` — spec 28 section 3/9.7: the batch CLI
// that drains the naming pass over every nameable register in a bundle. Same
// core (`runNamePass`) the spec-23 workers use with backend `haiku` (spec 28
// section 5, "one core, two callers").
// ---------------------------------------------------------------------------

/** Every nameable, not-yet-named register in `fn`, as ONE `NamePassFunctionTarget`
 *  (spec 28 section 9.1: one model call per function, not per register) --
 *  the default for `name llm-fill`. `renderFn` is `decompileFunction`'s
 *  scoped single-function render (BUGS 2026-09-11 "render() is O(whole-bundle)
 *  per call": this is what stopped calling `NameService.render({fn})`, which
 *  re-emits the whole module per call). Returns `[]` when `fn` has nothing
 *  left to name. */
function llmFillTargetsForFn(
  frames: ReadonlyMap<number, readonly Stmt[]>,
  store: OverlayStore,
  fn: number,
  renderFn: (fn: number) => string,
): readonly NamePassTarget[] {
  const nameable = listNameable(frames, fn, store).filter((reg) => reg.named === null); // spec 28 section 2: never rename an already-named slot
  if (nameable.length === 0) return [];
  const source = renderFn(fn);
  const ids = nameable.map((reg) => regId(fn, reg.reg));
  return [{ kind: "suggest-name", fn, regs: ids, context: { fn, targets: ids.map((id) => shortForm(id)), hints: bindingHints(source, fn, ids), source } }];
}

/** `--per-register`'s old landing-1 shape: one `NamePassTarget` (one backend
 *  call) per nameable register, kept for the tests and calling patterns that
 *  still want it. */
function llmFillTargetsForFnPerRegister(
  frames: ReadonlyMap<number, readonly Stmt[]>,
  store: OverlayStore,
  fn: number,
  renderFn: (fn: number) => string,
): readonly NamePassTarget[] {
  const nameable = listNameable(frames, fn, store);
  if (nameable.length === 0) return [];
  const source = renderFn(fn);
  const out: NamePassTarget[] = [];
  for (const reg of nameable) {
    if (reg.named !== null) continue;
    const id = regId(fn, reg.reg);
    out.push({ bindingId: id, kind: "suggest-name", context: { target: shortForm(id), fn, reg: reg.reg, source } });
  }
  return out;
}

async function runNameLlmFill(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv.includes("--help")) {
    process.stdout.write(
      "Usage: hbc2js name llm-fill <input.hbc> [--backend claude-cli|haiku|replay|heuristic|fake] [--budget-tokens N] [--recording <file>] [--only src] [--store <path>] [--per-register]\n",
    );
    return 0;
  }
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "name llm-fill <input.hbc> [--backend claude-cli|haiku|replay|heuristic|fake] [--budget-tokens N] [--recording <file>] [--only src] [--store <path>] [--per-register]",
      2,
      json,
    );
  }
  const budgetRaw = flagValue(argv, "--budget-tokens");
  const budgetTokens = budgetRaw !== undefined ? Number(budgetRaw) : undefined;
  const perRegister = argv.includes("--per-register");
  const onlyArg = flagValue(argv, "--only");
  if (onlyArg !== undefined && onlyArg !== "src") {
    fail(ErrorCode.E_USAGE, `name llm-fill: --only must be "src", got ${onlyArg}`, 2, json);
  }
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  // Scoped per-function render, not `service.render({fn})` (BUGS 2026-09-11):
  // reads `hbc`'s own bytes once, independent of `buildAnalysis`'s copy.
  const bytes = readFileSync(hbc);

  let analysis: ReturnType<typeof analyseModule>;
  let allowedFns: ReadonlySet<number> | null = null;
  let serviceStrictEnv = true;
  if (onlyArg === "src") {
    const scope = await computeSrcScope(hbc, bytes);
    analysis = scope.analysis;
    allowedFns = scope.srcFns;
    serviceStrictEnv = false;
    if (!json) {
      process.stderr.write(`name llm-fill: --only src selected ${String(scope.srcModuleCount)}/${String(scope.totalModuleCount)} module(s)\n`);
    }
  } else {
    analysis = await buildAnalysis(hbc);
  }
  const store = OverlayStore.load(storePath, hbc);
  const service = new NameService(analysis, store, { strictEnv: serviceStrictEnv });
  const frames = rawFrameBodies(analysis, { strictEnv: serviceStrictEnv });
  const backend = llmFillBackend(argv, json);
  const preparedForRender = prepareModule(bytes, { strictEnv: false });
  const renderFn = (fn: number): string => decompileFunction(bytes, fn, { strictEnv: false, prepared: preparedForRender }).code;

  const totalFnsToConsider = allowedFns !== null ? allowedFns.size : analysis.module.functions.length;
  let fnsConsidered = 0;
  const collectionProgressEvery = Math.max(1, Math.floor(totalFnsToConsider / 20));
  const targets: NamePassTarget[] = [];
  for (let fn = 0; fn < analysis.module.functions.length; fn++) {
    if (allowedFns !== null && !allowedFns.has(fn)) continue;
    fnsConsidered += 1;
    targets.push(...(perRegister ? llmFillTargetsForFnPerRegister(frames, store, fn, renderFn) : llmFillTargetsForFn(frames, store, fn, renderFn)));
    if (!json && (fnsConsidered % collectionProgressEvery === 0 || fnsConsidered === totalFnsToConsider)) {
      process.stderr.write(`name llm-fill: collecting ${String(fnsConsidered)}/${String(totalFnsToConsider)} function(s) (${String(targets.length)} target(s) so far)\n`);
    }
  }
  if (!json) process.stderr.write(`name llm-fill: ${String(targets.length)} target(s) collected, starting the naming pass\n`);

  const onProgress = json
    ? undefined
    : (p: { readonly index: number; readonly total: number; readonly target: NamePassTarget }): void => {
        const t = p.target;
        const label = "regs" in t ? `fn ${String(t.fn)} (${String(t.regs.length)} reg(s))` : `fn ${String(t.context["fn"])} r${String(t.context["reg"])}`;
        process.stderr.write(`name llm-fill: target ${String(p.index + 1)}/${String(p.total)}: ${label}\n`);
      };

  const result = await runNamePass(targets, {
    backend,
    service,
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(onProgress !== undefined ? { onProgress } : {}),
  });
  store.save(storePath);
  const named = namedCount(result.outcomes);
  const summary = {
    targets: targets.length,
    named,
    droppedUnknownNames: result.droppedUnknownNames,
    tokensUsed: result.tokensUsed,
    stoppedAtBudget: result.stoppedAtBudget,
    equiv: result.equiv.verdict,
  };
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    process.stdout.write(
      `named ${String(named)}/${String(targets.length)} targets (tokens ${String(result.tokensUsed)}, equiv ${result.equiv.verdict}` +
        `${result.stoppedAtBudget ? ", budget-stopped" : ""})\n`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// `hbc2js readability rewrite <input.hbc> --fn N --code <file>` — spec 28
// section 9.7's `readability rewrite` verb, landing 2. The candidate comes
// from a FILE, not from the network: whoever produced it (the Haiku backend,
// another agent, a human) is irrelevant to the gate, which only ever asks the
// equivalence oracle. Exit 0 = accepted, 1 = rejected, 2 = usage.
// ---------------------------------------------------------------------------
async function runReadabilityRewrite(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "readability rewrite <input.hbc> --fn N --code <candidate.js> [--evidence <text>] [--out <sidecar.json>] [--out-js <file>] [--fuzz N] [--json]",
      2,
      json,
    );
  }
  const fnRaw = flagValue(argv, "--fn");
  const codePath = flagValue(argv, "--code");
  if (fnRaw === undefined || codePath === undefined) {
    fail(ErrorCode.E_USAGE, "readability rewrite needs --fn <index> and --code <candidate.js>", 2, json);
  }
  const fn = Number(fnRaw);
  if (!Number.isInteger(fn) || fn < 0) fail(ErrorCode.E_USAGE, `readability rewrite --fn must be a function index, got ${String(fnRaw)}`, 2, json);
  const fuzzRaw = flagValue(argv, "--fuzz");
  const faithful = decompile(readFileSync(hbc)).code;
  const proposal: RewriteProposal = {
    fn,
    code: readFileSync(codePath as string, "utf8"),
    confidence: "med",
    evidence: flagValue(argv, "--evidence") ?? `${codePath as string}`,
  };
  const attempt = await gateRewrite(proposal, {
    faithfulCode: faithful,
    hbcPath: hbc,
    outputPath: flagValue(argv, "--out-js") ?? `${hbc}.js`,
    ...(fuzzRaw !== undefined ? { fuzz: Number(fuzzRaw) } : {}),
  });
  const outJs = flagValue(argv, "--out-js");
  if (attempt.accepted && outJs !== undefined) writeFileSync(outJs, attempt.code);
  const sidecar = flagValue(argv, "--out");
  if (attempt.record !== undefined && sidecar !== undefined) writeFileSync(sidecar, rewriteSidecar([attempt.record]));
  if (json) {
    process.stdout.write(`${JSON.stringify({ fn, verdict: attempt.verdict, accepted: attempt.accepted, detail: attempt.detail, equiv: attempt.proof ?? null })}\n`);
  } else {
    process.stdout.write(`${attempt.verdict} — ${attempt.detail}\n`);
    if (!attempt.accepted) process.stdout.write("the faithful decompile is unchanged\n");
  }
  return attempt.accepted ? 0 : 1;
}

// ---------------------------------------------------------------------------
// `hbc2js readability review <input.hbc> [--adversarial]` — spec 28 section
// 9.7's `readability review` verb (landing 5). Reviews the LLM-sourced
// suggestions already sitting in the overlay store (section 1d's queue);
// `--adversarial` runs section 1b step 8's re-check over the high-value ones
// (security-relevant via `--security-relevant fn:reg,...`, or `high`
// confidence) and demotes any `misleading` verdict in place. Never touches
// the network on its own -- `--backend haiku` is the only path that can, same
// as `name llm-fill`.
// ---------------------------------------------------------------------------
function parseSecurityRelevantFlag(argv: readonly string[]): ReadonlySet<string> {
  const raw = flagValue(argv, "--security-relevant");
  if (raw === undefined || raw.trim() === "") return new Set();
  const out = new Set<string>();
  for (const pair of raw.split(",")) {
    const [fnRaw, regRaw] = pair.split(":");
    const fn = Number(fnRaw);
    const reg = Number(regRaw);
    if (!Number.isInteger(fn) || !Number.isInteger(reg)) continue;
    out.add(bindingKey(regId(fn, reg)));
  }
  return out;
}

async function runReadabilityReview(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const adversarial = argv.includes("--adversarial");
  const hbc = argv[0];
  if (hbc === undefined || hbc.startsWith("-")) {
    fail(
      ErrorCode.E_USAGE,
      "readability review <input.hbc> [--adversarial] [--backend haiku|replay|heuristic] [--recording <file>] [--security-relevant fn:reg,...] [--store <path>] [--json]",
      2,
      json,
    );
  }
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  const store = OverlayStore.load(storePath, hbc);
  const suggested = store.search({ source: "llm" });

  let flagged = 0;
  if (adversarial && suggested.length > 0) {
    const backend = llmFillBackend(argv, json);
    const securityRelevant = parseSecurityRelevantFlag(argv);
    const targets = suggested.map((r) => ({
      targetId: bindingKey(r.id),
      proposedName: r.name,
      confidence: r.confidence,
      evidence: r.evidence,
      securityRelevant: securityRelevant.has(bindingKey(r.id)),
    }));
    const verdicts = await runAdversarialRecheck(targets, backend);
    const byId = new Map(suggested.map((r) => [bindingKey(r.id), r]));
    for (const v of verdicts) {
      if (!v.misleading) continue;
      const record = byId.get(v.targetId);
      if (record === undefined) continue;
      const flaggedEvidence = `[flagged: misleading] ${v.rationale} (was: ${record.evidence})`;
      if (store.demote(record.id, { confidence: "low", evidence: flaggedEvidence }) !== null) flagged += 1;
    }
    store.save(storePath);
  }
  const summary = { reviewed: suggested.length, adversarial, flagged };
  if (json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else process.stdout.write(`reviewed ${String(suggested.length)} suggested name(s)${adversarial ? `, flagged ${String(flagged)} misleading` : ""}\n`);
  return 0;
}

async function runReadabilityAgentCmd(argv: readonly string[]): Promise<number> {
  const json = argv.includes("--json");
  const projectDir = argv.find((a) => !a.startsWith("-"));
  if (argv.includes("--help") || projectDir === undefined) {
    process.stdout.write(
      "Usage: hbc2js readability agent <project> --module M | --fn N | --file <path> --hbc <bundle.hbc> [--llm-backend <id>] [--model <m>] [--max-turns N] [--budget-tokens N] [--json]\n",
    );
    return argv.includes("--help") ? 0 : 2;
  }
  const moduleRaw = flagValue(argv, "--module");
  const fnRaw = flagValue(argv, "--fn");
  const file = flagValue(argv, "--file");
  const scope = {
    ...(moduleRaw !== undefined ? { module: Number(moduleRaw) } : {}),
    ...(fnRaw !== undefined ? { fn: Number(fnRaw) } : {}),
    ...(file !== undefined ? { file } : {}),
  };
  if (Object.keys(scope).length !== 1) {
    fail(ErrorCode.E_USAGE, "readability agent needs exactly one of --module <id>, --fn <id>, --file <path>", 2, json);
  }
  const hbc = flagValue(argv, "--hbc");
  const llmBackend = flagValue(argv, "--llm-backend");
  const model = flagValue(argv, "--model");
  const maxTurnsRaw = flagValue(argv, "--max-turns");
  const budgetRaw = flagValue(argv, "--budget-tokens");
  try {
    const result = await runReadabilityAgent({
      projectDir,
      scope,
      ...(hbc !== undefined ? { hbc } : {}),
      ...(llmBackend !== undefined ? { llmBackend } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxTurnsRaw !== undefined ? { maxTurns: Number(maxTurnsRaw) } : {}),
      ...(budgetRaw !== undefined ? { budgetTokens: Number(budgetRaw) } : {}),
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`${result.resultText}\n`);
      process.stdout.write(`--- end-of-run check ---\n`);
      process.stdout.write(`tool calls: ${String(result.toolCalls)}\n`);
      process.stdout.write(`wrote ${String(result.written.length)} suggestion(s) (all tier:suggested)\n`);
      for (const item of result.written) {
        if (item.kind === "name") process.stdout.write(`  name: ${item.bindingId} -> ${item.name}\n`);
      }
      if (result.equiv !== undefined) process.stdout.write(`tree equiv: ${result.equiv.verdict} — ${result.equiv.why}\n`);
      process.stdout.write(`tokens in/out: ${String(result.usage.tokensIn ?? 0)}/${String(result.usage.tokensOut ?? 0)}\n`);
    }
    // item 3d: zero tool calls (or a crashed/timed-out child) is a failure,
    // not a quiet success -- `result.exitCode` already folds both in.
    return result.exitCode === 0 ? 0 : 1;
  } catch (e) {
    const message = e instanceof AgentDriverError || e instanceof Error ? e.message : String(e);
    if (json) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    else process.stderr.write(`hbc2js readability agent: ${message}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// `hbc2js query <verb> …` — docs/specs/10-artifact-format.md §3. A thin
// formatting wrapper over `ArtifactService`; the caps + truncation markers
// here are the CLI's own presentation of §3.1's bounds, never a second
// source of truth for them (the service already slices to the cap).
// ---------------------------------------------------------------------------
function edgeLine(e: {
  readonly fn: number | string;
  readonly file: string | null;
  readonly line: number | null;
  readonly kind: string;
  readonly why?: string;
  readonly confidence?: "points-to";
  readonly exportName?: string;
  readonly module?: number;
}): string {
  const loc = e.file !== null && e.line !== null ? `${e.file}:${e.line}` : "";
  const target = typeof e.fn === "number" ? `fn:${e.fn}` : e.fn;
  const why = e.why !== undefined ? ` why:${e.why}` : "";
  // §14.4: a points-to edge is marked so it can never read as a direct edge.
  const pt = e.confidence === undefined ? "" : ` confidence:${e.confidence} via:m:${e.module ?? "-"}.${e.exportName ?? "-"}`;
  return [target, loc, e.kind + why + pt].filter((s) => s.length > 0).join(" ");
}

/** `query object-tables` text output shows at most this many members per
 *  table before `… (+n more)` — the inventory is a map of the bundle, not a
 *  dump (spec 10 §3.1). */
const MEMBER_LINES = 20;

function runQuery(argv: readonly string[]): void {
  const verb = argv[0];
  const rest = argv.slice(1).filter((a) => a !== "--all" && a !== "--json");
  const json = argv.includes("--json");
  const all = argv.includes("--all");
  const artifactDir = flagValue(argv, "--artifact");
  const hbc = flagValue(argv, "--hbc");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "query <verb> --artifact <dir> …", 2, json);

  let svc: ArtifactService;
  try {
    svc = new ArtifactService(artifactDir, hbc !== undefined ? { hbc } : {});
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const positional = rest.filter((a) => !a.startsWith("--"));

  try {
    if (verb === "fn") {
      const summary = svc.fn(Number(positional[0]));
      if (json) {
        process.stdout.write(JSON.stringify(summary) + "\n");
      } else {
        process.stdout.write(
          [
            `fn:${summary.fn} name:${summary.name ?? "-"} overlayName:${summary.overlayName ?? "-"}`,
            `module:${summary.module ?? "-"} file:${summary.file ?? "-"}${summary.lines !== null ? `:${summary.lines[0]}-${summary.lines[1]}` : ""}`,
            `params:${summary.params} kind:${summary.kind}`,
            `edges in:${summary.edgesIn} out:${summary.edgesOut} native:${summary.nativeSurfaceCount}`,
            ...(summary.degraded !== null ? [`! degraded: ${summary.degraded}`] : []),
          ].join("\n") + "\n",
        );
      }
    } else if (verb === "who-calls" || verb === "calls-from") {
      const fn = Number(positional[0]);
      const result = verb === "who-calls" ? svc.whoCalls(fn, { all }) : { ...svc.callsFrom(fn, { all }), unknownInScope: undefined };
      if (json) {
        process.stdout.write(JSON.stringify(result) + "\n");
      } else {
        for (const e of result.rows) process.stdout.write(`${edgeLine(e)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
        if ("unknownInScope" in result && result.unknownInScope !== undefined) process.stdout.write(`unknown-callee edges in scope: ${result.unknownInScope}\n`);
      }
    } else if (verb === "who-calls-by-name") {
      // `who-calls-by-name <fn:N>` or `who-calls-by-name --name X` (§14).
      const nameArg = flagValue(argv, "--name");
      const fnArg = positional[0];
      let result;
      if (nameArg !== undefined) {
        result = svc.whoCallsByName({ name: nameArg }, { all });
      } else if (fnArg !== undefined) {
        const fn = fnArg.startsWith("fn:") ? Number(fnArg.slice(3)) : Number(fnArg);
        result = svc.whoCallsByName({ fn }, { all });
      } else {
        fail(ErrorCode.E_USAGE, "query who-calls-by-name <fn:N | --name X> …", 2, json);
        return;
      }
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const n of result.names) {
          if (n.ambiguous) process.stdout.write(`! name "${n.name}" ambiguous: ${n.why}\n`);
          else if (n.sid === null) process.stdout.write(`- name "${n.name}": ${n.why}\n`);
          else process.stdout.write(`# name "${n.name}" (sid:${n.sid})\n`);
        }
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} name:${r.name} ${r.role} n:${r.n} ${r.file ?? "-"}:${r.line ?? "-"} confidence:${r.confidence}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
        if (result.excludedModule !== null) process.stdout.write(`excluded exporting module: ${result.excludedModule}\n`);
      }
    } else if (verb === "object-tables") {
      const num = (flag: string): number | undefined => {
        const v = flagValue(argv, flag);
        return v === undefined ? undefined : Number(v);
      };
      const result = svc.objectTables({
        ...(num("--min-props") !== undefined ? { minProps: num("--min-props")! } : {}),
        ...(num("--string-ratio") !== undefined ? { stringRatio: num("--string-ratio")! } : {}),
        ...(num("--module") !== undefined ? { module: num("--module")! } : {}),
        ...(num("--min-matched") !== undefined ? { minMatched: num("--min-matched")! } : {}),
        ...(num("--limit") !== undefined ? { limit: num("--limit")! } : {}),
        ...(flagValue(argv, "--key") !== undefined ? { key: flagValue(argv, "--key")! } : {}),
        ...(flagValue(argv, "--value") !== undefined ? { value: flagValue(argv, "--value")! } : {}),
        ...(all ? { limit: Number.MAX_SAFE_INTEGER } : {}),
      });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const t of result.tables) {
          process.stdout.write(`fn ${t.fn} @${t.offset}  module ${t.module ?? "-"}  keys=${t.members.length} strings=${t.strings} matched=${t.matched}\n`);
          for (const m of t.members.slice(0, MEMBER_LINES)) {
            process.stdout.write(`  ${m.key}: ${m.kind === "string" ? m.value : m.kind === "computed" ? "<computed>" : `<${m.kind}>`}\n`);
          }
          if (t.members.length > MEMBER_LINES) process.stdout.write(`  … (+${t.members.length - MEMBER_LINES} more)\n`);
        }
        const tl = truncationLine(result.total, result.tables.length, "--limit N or --all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total} scanned:${result.scanned}\n`);
      }
    } else if (verb === "template-injections") {
      const num = (flag: string): number | undefined => {
        const v = flagValue(argv, flag);
        return v === undefined ? undefined : Number(v);
      };
      const result = svc.templateInjections({
        ...(num("--module") !== undefined ? { module: num("--module")! } : {}),
        ...(num("--limit") !== undefined ? { limit: num("--limit")! } : {}),
        all,
      });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) {
          process.stdout.write(
            `fn:${r.fn} @${r.offset} module:${r.module ?? "-"} kind:${r.kind} subs-in-quotes:${r.substitutions}/${r.nSubs} ${r.quote}\n  …${r.prefix}${r.quote}[${r.substitutions} sub${r.substitutions === 1 ? "" : "s"}]${r.quote}${r.suffix}…\n`,
          );
        }
        const tl = truncationLine(result.total, result.rows.length, "--limit N or --all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total} scanned:${result.scanned}\n`);
      }
    } else if (verb === "string") {
      const sid = Number(positional[0]);
      const showFull = argv.includes("--full");
      const { value, uses } = svc.string(sid);
      if (json) {
        process.stdout.write(JSON.stringify({ value, uses }) + "\n");
      } else {
        if (value === undefined) process.stdout.write(`sid:${sid} <no such string>\n`);
        else if ("v" in value) process.stdout.write(`${value.v}\n`);
        else process.stdout.write(showFull ? `${value.head}… [truncated, len:${value.len} sha256:${value.sha256}]\n` : `${value.head}… [head only, len:${value.len}; use --full]\n`);
        for (const u of uses.rows) process.stdout.write(`fn:${u.fn} ${u.role} n:${u.n} module:${svc.moduleOfFn(u.fn) ?? "-"}\n`);
        if (value !== undefined && uses.total === 0) process.stdout.write(`no rows: no function loads sid ${sid} by operand (it may live only in an object/array literal)\n`);
        const tl = truncationLine(uses.total, uses.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
      }
    } else if (verb === "string-uses") {
      const sid = Number(positional[0]);
      const fnFlag = flagValue(argv, "--fn");
      const result = svc.stringUseSites(sid, { ...(fnFlag !== undefined ? { fn: Number(fnFlag) } : {}), all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.fnName ?? "-"} pc:${r.pc} ${r.opcode} ${r.role} module:${r.moduleId ?? "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no use sites of sid ${sid}${fnFlag !== undefined ? ` in fn ${fnFlag}` : ""}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "string-grep") {
      const grep = svc.stringGrep(positional[0] as string, { all });
      // F12: the functions and modules that load each string, so an agent
      // doesn't have to run `query string` once per sid.
      const result = {
        ...grep,
        rows: grep.rows.map((r) => {
          const fns = [...new Set(svc.string(r.sid).uses.rows.map((u) => u.fn))];
          const modules = [...new Set(fns.map((f) => svc.moduleOfFn(f)).filter((m): m is number => m !== null))];
          return { ...r, fns, modules };
        }),
      };
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.sid}  ${r.head}  ${r.uses}  fns:${r.fns.join(",") || "-"}  modules:${r.modules.join(",") || "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no string in this artifact's string table contains ${JSON.stringify(positional[0])}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "global-uses") {
      const result = svc.globalUses(positional[0] as string, { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.access} n:${r.n} ${r.file ?? "-"}:${r.line ?? "-"}\n`);
        if (result.total === 0) process.stdout.write(`no rows: no function reads or writes the global ${JSON.stringify(positional[0])} by name (a call through an alias or a property of another object is not counted)\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "native" && ["modules", "module", "seams", "manifest", "resources"].includes(positional[0] ?? "")) {
      // spec 27 §L5: `query native modules|module <X>|seams|manifest|
      // resources`, over the native/ tables (L1-L4) — a DIFFERENT surface
      // from the legacy `query native --fn N` branch below (that one is
      // spec 10's own JS-side host-access surface, `native.jsonl`; this one
      // reads `native/*.jsonl` -- the APK-ingested tables). Distinguished by
      // the first positional token so both stay reachable.
      const sub = positional[0];
      if (sub === "modules") {
        const result = svc.nativeModules({ all });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const m of result.rows) process.stdout.write(`${m.key} jsName:${m.jsName ?? "-"} kind:${m.kind} firstParty:${m.firstParty ?? "-"} methods:${m.methods.length}\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      } else if (sub === "module") {
        const x = positional[1];
        if (x === undefined) fail(ErrorCode.E_USAGE, "query native module <X> --artifact <dir>", 2, json);
        const result = svc.nativeModule(x as string);
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else if (result === null) process.stdout.write(`no such native module: ${x}\n`);
        else {
          const m = result.module;
          process.stdout.write(`${m.key} jsName:${m.jsName ?? "-"} kind:${m.kind} implClass:${m.implClass} nameEvidence:${m.nameEvidence} firstParty:${m.firstParty ?? "-"}\n`);
          for (const meth of m.methods) process.stdout.write(`  method ${meth.jsName} -> ${meth.nativeMethod}\n`);
          for (const s of result.seams) process.stdout.write(`  seam ${s.key} status:${s.status}\n`);
        }
      } else if (sub === "seams") {
        const status = flagValue(argv, "--status");
        const firstParty = argv.includes("--first-party") ? true : undefined;
        const result = svc.seams({
          ...(status !== undefined ? { status: status as "linked" | "js-only" | "native-only" } : {}),
          ...(firstParty !== undefined ? { firstParty } : {}),
          all,
        });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const s of result.rows) process.stdout.write(`${s.key} status:${s.status} jsName:${s.jsName ?? "-"} native:${s.native?.module ?? "-"} firstParty:${s.firstParty ?? "-"}\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      } else if (sub === "manifest") {
        const result = svc.nativeManifest();
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else if (result === null) process.stdout.write("no native side ingested into this artifact\n");
        else process.stdout.write(`package:${result.package ?? "-"} versionName:${result.versionName ?? "-"} versionCode:${result.versionCode ?? "-"} permissions:${result.permissions.length} components:${result.components.length}\n`);
      } else {
        const key = flagValue(argv, "--key");
        if (key === undefined) fail(ErrorCode.E_USAGE, "query native resources --key <re> --artifact <dir>", 2, json);
        const result = svc.nativeResources(key as string, { all });
        if (json) process.stdout.write(JSON.stringify(result) + "\n");
        else {
          for (const r of result.rows) process.stdout.write(`${r.key} = ${JSON.stringify(r.value)} [${r.config}]\n`);
          const tl = truncationLine(result.total, result.rows.length, "--all");
          if (tl !== null) process.stdout.write(`${tl}\n`);
          process.stdout.write(`total:${result.total}\n`);
        }
      }
    } else if (verb === "native") {
      const fnFilter = flagValue(argv, "--fn");
      const result = svc.native({ ...(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}), all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`fn:${r.fn} ${r.surface} ${r.name} n:${r.n}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "module") {
      const result = svc.module(Number(positional[0]));
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else
        process.stdout.write(
          `file:${result.file ?? "-"}\ndeps:${result.deps.join(",") || "-"}\ndependents:${result.dependents.join(",") || "-"}\nownedFnCount:${result.ownedFnCount}\n`,
        );
    } else if (verb === "source") {
      const fn = Number(positional[0]);
      const linesArg = flagValue(argv, "--lines");
      const range = linesArg !== undefined ? (linesArg.split("-").map(Number) as [number, number]) : undefined;
      process.stdout.write(svc.source(fn, range) + "\n");
    } else {
      fail(ErrorCode.E_USAGE, "query <fn|who-calls|who-calls-by-name|calls-from|string|string-uses|string-grep|global-uses|native|object-tables|template-injections|module|source> …", 2, json);
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

// ---------------------------------------------------------------------------
// `hbc2js project <verb> …` — docs/specs/11-project-store.md §3, §7 step 5.
// A thin formatting wrapper over `ProjectService`, same split as `query`'s
// CLI is over `ArtifactService` — the caps/truncation markers here present
// `ProjectService`'s already-bounded row sets, never a second source of
// truth for the §3.1 caps.
// ---------------------------------------------------------------------------
function requireProv(argv: readonly string[], json: boolean): Provenance {
  const source = flagValue(argv, "--prov-source");
  const who = flagValue(argv, "--prov-who");
  const run = flagValue(argv, "--prov-run");
  if (source === undefined || who === undefined || !["human", "llm", "tool"].includes(source)) {
    fail(ErrorCode.E_USAGE, "project <write-verb>: needs --prov-source <human|llm|tool> --prov-who <id> [--prov-run <id>]", 2, json);
  }
  return { source: source as Provenance["source"], who, ...(run !== undefined ? { run } : {}) };
}

/** `--evidence ref=role` (repeatable); `=` is unambiguous against the ref
 *  vocabulary's own `:`-separated prefixes (`fn:`/`reg:F:R`/`sid:`/`mod:`/
 *  `trace:`/`fuzz:`/`repro:`, none of which contain `=`). */
function parseEvidence(argv: readonly string[]): readonly EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--evidence" && i + 1 < argv.length) {
      const raw = argv[i + 1] as string;
      const eq = raw.indexOf("=");
      refs.push(eq >= 0 ? { ref: raw.slice(0, eq), role: raw.slice(eq + 1) } : { ref: raw, role: "context" });
    }
  }
  return refs;
}

function annotationLine(row: AnnotationRow): string {
  if (row.type === "tag") return `tag ${row.record.tag} ${provLine(row.record.prov)}${row.record.note !== undefined ? ` "${row.record.note}"` : ""}`;
  if (row.type === "comment") return `comment${row.record.range !== undefined ? ` L${row.record.range.line}` : ""} "${row.record.body.slice(0, 60)}"`;
  const rf: ResolvedFinding = row.record;
  return `finding#${rf.record.rid} ${rf.record.severity} ${rf.status} "${rf.record.claim.slice(0, 40)}"`;
}

function provLine(prov: Provenance): string {
  return prov.run !== undefined ? `${prov.source}@${prov.run}` : prov.source;
}

function runProject(argv: readonly string[]): void {
  const verb = argv[0];
  const sub = argv[1];
  const json = argv.includes("--json");
  const all = argv.includes("--all");
  const artifactDir = flagValue(argv, "--artifact");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "project <verb> --artifact <dir> …", 2, json);

  let artifact: ArtifactService;
  let svc: ProjectService;
  try {
    artifact = new ArtifactService(artifactDir);
    svc = new ProjectService(artifactDir, artifact);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const rest = argv.slice(verb === "tag" || verb === "finding" || verb === "bookmark" || verb === "comment" ? 2 : 1);
  const positional = rest.filter((a) => !a.startsWith("--"));

  try {
    if (verb === "for-fn") {
      const result = svc.forFn(Number(positional[0]), { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${annotationLine(r)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "tag" && sub === "set") {
      const target = positional[0] as string;
      const tag = positional[1] as Tag;
      const note = flagValue(argv, "--note");
      const prov = requireProv(argv, json);
      const result = svc.setTag(target, tag, prov, note !== undefined ? { note } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "tag" && sub === "get") {
      const result = svc.tagsOn(positional[0] as string);
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.tag} ${provLine(r.prov)}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
      }
    } else if (verb === "findings") {
      const tag = flagValue(argv, "--tag");
      const severity = flagValue(argv, "--severity");
      const status = flagValue(argv, "--status");
      const result = svc.findings(
        { ...(tag !== undefined ? { tag: tag as Tag } : {}), ...(severity !== undefined ? { severity: severity as Severity } : {}), ...(status !== undefined ? { status: status as FindingStatus } : {}) },
        { all },
      );
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const rf of result.rows) process.stdout.write(`#${rf.record.rid} ${rf.record.severity} ${rf.status} ${rf.record.target} "${rf.record.claim.slice(0, 40)}"\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "finding" && sub === "show") {
      const rf = svc.finding(positional[0] as string);
      if (rf === null) fail(ErrorCode.E_USAGE, `finding show: no such finding ${positional[0]}`, 2, json);
      if (json) process.stdout.write(JSON.stringify(rf) + "\n");
      else {
        process.stdout.write(`finding#${rf.record.rid} ${rf.record.severity} ${rf.status} ${rf.record.target} valid:${rf.valid}\n`);
        process.stdout.write(`claim: ${rf.record.claim}\n`);
        for (const e of rf.refs) process.stdout.write(`evidence ${e.ref.ref} [${e.ref.role}] resolved:${e.resolved}\n`);
      }
    } else if (verb === "finding" && sub === "add") {
      const target = positional[0] as string;
      const claim = flagValue(argv, "--claim") ?? "";
      const severity = (flagValue(argv, "--severity") ?? "low") as Severity;
      const cwe = flagValue(argv, "--cwe");
      const prov = requireProv(argv, json);
      const evidence = parseEvidence(argv);
      const result = svc.addFinding({ target, claim, severity, evidence, prov, ...(cwe !== undefined ? { cwe } : {}) });
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "finding" && sub === "set-status") {
      const rid = positional[0] as string;
      const to = positional[1] as FindingStatus;
      const prov = requireProv(argv, json);
      const evidence = parseEvidence(argv);
      const result = svc.setFindingStatus(rid, to, evidence, prov);
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "comment" && sub === "add") {
      const target = positional[0] as string;
      const body = flagValue(argv, "--body") ?? "";
      const rangeArg = flagValue(argv, "--range");
      const prov = requireProv(argv, json);
      const range = rangeArg !== undefined ? (rangeArg.includes(":") ? { line: Number(rangeArg.split(":")[0]), col: Number(rangeArg.split(":")[1]) } : { line: Number(rangeArg) }) : undefined;
      const result = svc.addComment(target, body, prov, range !== undefined ? { range } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "comments") {
      const result = svc.comments(Number(positional[0]), { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.rid}${r.range !== undefined ? ` L${r.range.line}` : ""} "${r.body.slice(0, 60)}"\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "bookmark" && sub === "add") {
      const target = positional[0] as string;
      const label = flagValue(argv, "--label");
      const prov = requireProv(argv, json);
      const result = svc.addBookmark(target, prov, label !== undefined ? { label } : {});
      process.stdout.write(`${result.line}\n`);
    } else if (verb === "bookmarks") {
      const fnFilter = flagValue(argv, "--fn");
      const result = svc.bookmarks(fnFilter !== undefined ? { fn: Number(fnFilter) } : {}, { all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`${r.target}${r.label !== undefined ? ` "${r.label}"` : ""}\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "orphans") {
      const result = svc.orphans({ all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) {
          const ctxBits = [r.ctx.name, r.ctx.loc, r.ctx.ownerFn].filter((x) => x !== undefined).join(" ");
          process.stdout.write(`${r.kind}#${r.rid} ${r.target}${ctxBits !== "" ? ` [${ctxBits}]` : ""}\n`);
        }
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "conflicts") {
      const result = svc.conflicts({ all });
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        for (const r of result.rows) process.stdout.write(`conflict#${r.record.rid} ${r.file} ${r.record.target} rids:[${r.record.rids.join(",")}]\n`);
        const tl = truncationLine(result.total, result.rows.length, "--all");
        if (tl !== null) process.stdout.write(`${tl}\n`);
        process.stdout.write(`total:${result.total}\n`);
      }
    } else if (verb === "merge") {
      const otherDir = positional[0];
      if (otherDir === undefined) fail(ErrorCode.E_USAGE, "project merge <otherArtifactDir>", 2, json);
      const result = svc.mergeFrom(otherDir as string);
      if (json) process.stdout.write(JSON.stringify(result) + "\n");
      else process.stdout.write(`merged ${otherDir}: conflicts:${result.conflictCount}\n`);
    } else if (verb === "stat") {
      const s = svc.stat();
      if (json) process.stdout.write(JSON.stringify(s) + "\n");
      else {
        process.stdout.write(`comments:${s.comments} tags:${s.tags} bookmarks:${s.bookmarks} findings:${s.findings}\n`);
        process.stdout.write(`invalidFindings:${s.invalidFindings} orphans:${s.orphans} conflicts:${s.conflicts}\n`);
      }
    } else {
      fail(
        ErrorCode.E_USAGE,
        "project <for-fn|tag set|tag get|findings|finding show|finding add|finding set-status|comment add|comments|bookmark add|bookmarks|orphans|conflicts|merge <dir>|stat> …",
        2,
        json,
      );
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

/** `hbc2js secrets <verb> --artifact <dir> …` (spec 12 §5). Every verb here
 *  is a read over `SecretsService`'s own bounds (§5's table) — `scan` is the
 *  one verb that writes, and it self-provenances its findings as
 *  `prov.source:"tool"` inside `SecretsService.scan()` (module header), so
 *  unlike `project`'s write verbs this command never needs `--prov-*`
 *  flags. `show`/`hosts`/`paths` need the artifact ROOT `SecretsService`
 *  already resolves against (deliverable 1 of this step's layout fix);
 *  `hosts`/`paths` are honestly empty until the spec-11 tag taxonomy lands
 *  (module header in src/secrets/service.ts) — not a bug in this wiring. */
function runSecrets(argv: readonly string[]): void {
  const verb = argv[0];
  const json = argv.includes("--json");
  const force = argv.includes("--force");
  const artifactDir = flagValue(argv, "--artifact");
  if (artifactDir === undefined) fail(ErrorCode.E_USAGE, "secrets <verb> --artifact <dir> …", 2, json);

  let svc: SecretsService;
  try {
    // Open the same ArtifactService every other artifact-reading CLI verb
    // opens (e.g. `runProject` above) so a DB-backed (.hbcproj-only, spec 16
    // §2.4) artifact works here too — `SecretsService`'s legacy direct-disk
    // path (no `artifact` passed) only understands `index/strings.json` +
    // `index/string-uses.jsonl` on disk and throws ENOENT against a
    // DB-backed project (docs/BUGS.md `SecretsService` row). Fall back to
    // the legacy path only for the narrow index-only fixtures that have
    // neither a `manifest.json` nor a `.hbcproj` — `ArtifactService` cannot
    // open those at all (module header, src/secrets/service.ts).
    let artifact: ArtifactService | undefined;
    try {
      artifact = new ArtifactService(artifactDir);
    } catch {
      artifact = undefined;
    }
    svc = new SecretsService(artifact !== undefined ? { artifactDir, artifact } : { artifactDir });
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }

  const positional = argv.slice(1).filter((a) => !a.startsWith("--"));

  try {
    if (verb === "scan") {
      const summary = svc.scan({ force });
      if (json) process.stdout.write(JSON.stringify(summary) + "\n");
      else {
        process.stdout.write(
          `secrets scan: ${summary.new} new, ${summary.cached} cached, ${summary.skippedRefuted} refuted-skipped, ` +
            `${summary.total} strings scanned (${summary.wallTimeMs}ms)\n`,
        );
      }
    } else if (verb === "report") {
      const lines = svc.report();
      if (json) process.stdout.write(JSON.stringify({ lines }) + "\n");
      else for (const l of lines) process.stdout.write(`${l}\n`);
    } else if (verb === "list") {
      const category = flagValue(argv, "--category");
      const tier = flagValue(argv, "--tier");
      const rows = svc.list({ ...(category !== undefined ? { category } : {}), ...(tier !== undefined ? { tier: tier as SecretTier } : {}) });
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        for (const r of rows) {
          const patternId = r.ctx.patternId ?? "";
          const uses = r.evidence.filter((e) => e.role === "use-site").length;
          process.stdout.write(`#${r.id} ${r.ctx.tier ?? "-"} ${r.severity} ${r.target} uses:${uses} ${patternId}\n`);
        }
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else if (verb === "show") {
      const id = positional[0];
      if (id === undefined) fail(ErrorCode.E_USAGE, "secrets show <finding-id> --artifact <dir>", 2, json);
      const row = svc.list().find((r) => r.id === id);
      if (row === undefined) fail(ErrorCode.E_USAGE, `secrets show: no such finding ${id}`, 2, json);
      if (json) process.stdout.write(JSON.stringify(row) + "\n");
      else {
        process.stdout.write(`finding#${row!.id} ${row!.ctx.tier ?? "-"} ${row!.severity} ${row!.status} ${row!.target}\n`);
        for (const e of row!.evidence) {
          const span = e.span !== undefined ? ` span=[${e.span[0]},${e.span[1]}]` : "";
          process.stdout.write(`evidence ${e.ref} [${e.role}]${span}${e.note !== undefined ? ` ${e.note}` : ""}\n`);
        }
      }
    } else if (verb === "hosts") {
      const rows = svc.hosts();
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        const shown = argv.includes("--all") ? rows : rows.slice(0, 50);
        for (const r of shown) process.stdout.write(`${r.host}  paths:${r.paths}  fns:${r.fns}\n`);
        if (shown.length < rows.length) process.stdout.write(`… ${rows.length - shown.length} more (--all)\n`);
        if (rows.length === 0) process.stdout.write(`no rows: no http(s):// or ws(s):// URL literals in this artifact's string table\n`);
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else if (verb === "paths") {
      const host = positional[0];
      if (host === undefined) fail(ErrorCode.E_USAGE, "secrets paths <host> --artifact <dir>", 2, json);
      const rows = svc.paths(host as string);
      if (json) process.stdout.write(JSON.stringify({ rows, total: rows.length }) + "\n");
      else {
        const shown = argv.includes("--all") ? rows : rows.slice(0, 50);
        for (const r of shown) process.stdout.write(`${r.path}  fn:${r.fn >= 0 ? r.fn : "-"}\n`);
        if (shown.length < rows.length) process.stdout.write(`… ${rows.length - shown.length} more (--all)\n`);
        if (rows.length === 0) process.stdout.write(`no rows: no URL literal with host ${String(host)} (see hbc2js secrets hosts)\n`);
        process.stdout.write(`total:${rows.length}\n`);
      }
    } else {
      fail(ErrorCode.E_USAGE, "secrets <scan [--force]|report|list [--category c] [--tier t]|show <id>|hosts|paths <host>> --artifact <dir> …", 2, json);
    }
    process.exit(0);
  } catch (e) {
    const err = e instanceof Hbc2jsError ? e : new Hbc2jsError(ErrorCode.E_INTERNAL, e instanceof Error ? e.message : String(e));
    if (json) process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
    else process.stderr.write(`${err.message}\n`);
    process.exit(3);
  }
}

async function runRender(argv: readonly string[]): Promise<void> {
  const hbc = flagValue(argv, "--hbc") ?? argv.find((a) => !a.startsWith("-") && a.endsWith(".hbc"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, "render --hbc <input.hbc> [--fn N] [--store <path>] [--out <file>]", 2, false);
  const storePath = defaultStorePath(hbc, flagValue(argv, "--store"));
  const store = OverlayStore.load(storePath, hbc);
  const svc = new NameService(await buildAnalysis(hbc), store);
  const fnStr = flagValue(argv, "--fn");
  const out = svc.render(fnStr !== undefined ? { fn: Number(fnStr) } : {});
  for (const c of out.collisions) {
    process.stderr.write(`hbc2js render: collision in fn ${c.id.fn}: wanted "${c.wanted}", emitted "${c.rendered}"\n`);
    store.flagCollision(c.id, c.rendered);
  }
  if (out.collisions.length > 0) store.save(storePath);
  const outPath = flagValue(argv, "--out");
  if (outPath !== undefined) writeFileSync(outPath, out.code);
  else process.stdout.write(out.code);
  process.exit(0);
}

interface RenderModulesArgs {
  readonly hbc: string;
  readonly outDir: string;
  readonly tier: ReadableTier;
  readonly namesPath?: string;
  readonly only: "components" | "src" | "single";
  readonly moduleId?: number;
  readonly limit?: number;
  readonly overwrite: boolean;
}

async function runRenderModulesCore(args: RenderModulesArgs): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(args.hbc);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${args.hbc}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  const moduleName = basename(args.hbc);
  const jsxTier = args.tier === "jsx";
  const passesOpt = jsxTier ? { optIn: ["jsx-recover"] } : {};

  // ONE parse + ONE analysis for the whole batch: `splitProject` builds both
  // and exposes them (`SplitResult.module`/`.analysis`) precisely so a
  // caller doing more work against the same bytes never repeats them
  // (src/split/index.ts's own comment on that field; docs/BUGS.md
  // 2026-09-03 "index build 51.4% of decompile" was ~78% this exact gap).
  const splitResult = splitProject(bytes, { moduleName, ...(jsxTier ? { passes: passesOpt, jsx: true } : {}) });
  writeSplitResult(splitResult, args.outDir);
  writeArtifact({ bytes, splitResult, outDir: args.outDir, passes: passesOpt, strictEnv: false, form: "flat", overwrite: args.overwrite });
  const modulesIndex = JSON.parse(readFileSync(join(args.outDir, "index", "modules.json"), "utf8")) as ModulesIndex;

  let selectedIds: number[];
  if (args.only === "single") {
    if (args.moduleId === undefined) fail(ErrorCode.E_USAGE, "render-module requires --module N", 2, false);
    selectedIds = [args.moduleId];
  } else if (args.only === "components") {
    selectedIds = modulesIndex.modules.filter((m) => m.rendersJsx).map((m) => m.id);
  } else {
    // --only src: `computeSrcScope` runs its OWN splitProject+deps+segregate
    // call to classify modules (a second, separate parse -- it needs the
    // dependency classifier this batch does not otherwise build) but that
    // cost is paid ONCE for the whole selection step, never inside the
    // per-module render loop below.
    const scope = await computeSrcScope(args.hbc, bytes, { moduleName });
    const srcModuleIds = new Set<number>();
    for (const [fnStr, modId] of Object.entries(modulesIndex.fnOwnership)) {
      if (scope.srcFns.has(Number(fnStr))) srcModuleIds.add(modId);
    }
    selectedIds = modulesIndex.modules.filter((m) => srcModuleIds.has(m.id)).map((m) => m.id);
  }
  if (args.limit !== undefined) selectedIds = selectedIds.slice(0, args.limit);

  const store = args.namesPath !== undefined ? OverlayStore.load(args.namesPath, args.hbc) : undefined;
  const modulesJsonPath = join(args.outDir, "MODULES.json");
  const modulesJson = JSON.parse(readFileSync(modulesJsonPath, "utf8")) as {
    modules: { id: number; file: string; [k: string]: unknown }[];
    [k: string]: unknown;
  };
  const fileById = new Map(modulesJson.modules.map((m) => [m.id, m.file]));

  mkdirSync(join(args.outDir, "readable"), { recursive: true });
  let rendered = 0;
  let stubbed = 0;
  const readableByModuleId = new Map<number, string>();
  for (const id of selectedIds) {
    const entry = modulesIndex.modules.find((m) => m.id === id);
    if (entry === undefined || entry.factoryFn === null) continue;
    const out = renderModuleReadable(splitResult.analysis, entry.factoryFn, id, {
      tier: args.tier,
      passes: passesOpt,
      strictEnv: false,
      moduleName,
      ...(store !== undefined ? { store } : {}),
      dependencyAnnotations: { deps: entry.deps.map((d) => d.id) },
    });
    const relPath = `readable/${basename(fileById.get(id) ?? `module_${id}.js`)}`;
    writeFileSync(join(args.outDir, relPath), out.code);
    readableByModuleId.set(id, relPath);
    rendered += 1;
    stubbed += out.decompileDiagnostics;
  }

  modulesJson.modules = modulesJson.modules.map((m) => ({ ...m, readable: readableByModuleId.get(m.id) ?? null }));
  writeFileSync(modulesJsonPath, JSON.stringify(modulesJson, null, 2) + "\n");

  const selectionLabel = args.only === "single" ? `module ${String(args.moduleId)}` : `--only ${args.only}`;
  process.stdout.write(`hbc2js: rendered ${String(rendered)}/${String(modulesIndex.modules.length)} module(s) (${selectionLabel}, tier ${args.tier}) to ${join(args.outDir, "readable")}\n`);
  if (stubbed > 0) {
    process.stderr.write(`hbc2js: ${String(stubbed)} function(s) across the rendered modules could not be decompiled and were stubbed; see W_FUNCTION_STUBBED diagnostics.\n`);
  }
  process.exit(0);
}

function parseTierFlag(argv: readonly string[], usage: string): ReadableTier {
  const tier = flagValue(argv, "--tier") ?? "passes";
  if (tier !== "passes" && tier !== "jsx") fail(ErrorCode.E_USAGE, `${usage}: --tier must be "passes" or "jsx", got ${tier}`, 2, false);
  return tier;
}

async function runRenderModuleCmd(argv: readonly string[]): Promise<void> {
  const usage = "render-module <input.hbc> --module N [--tier passes|jsx] [--names <overlay>] [--out <dir>] [--overwrite]";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: hbc2js ${usage}\n`);
    process.exit(0);
  }
  const hbc = argv.find((a) => !a.startsWith("-"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, usage, 2, false);
  const moduleStr = flagValue(argv, "--module");
  if (moduleStr === undefined || !Number.isInteger(Number(moduleStr))) fail(ErrorCode.E_USAGE, `${usage} (--module N required)`, 2, false);
  const namesPath = flagValue(argv, "--names");
  await runRenderModulesCore({
    hbc,
    outDir: flagValue(argv, "--out") ?? mkdtempSync(join(tmpdir(), "hbc2js-render-module-")),
    tier: parseTierFlag(argv, "render-module"),
    only: "single",
    moduleId: Number(moduleStr),
    overwrite: argv.includes("--overwrite"),
    ...(namesPath !== undefined ? { namesPath } : {}),
  });
}

async function runRenderModulesCmd(argv: readonly string[]): Promise<void> {
  const usage = "render-modules <input.hbc> --only components|src [--limit N] [--tier passes|jsx] [--names <overlay>] [--out <dir>] [--overwrite]";
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: hbc2js ${usage}\n`);
    process.exit(0);
  }
  const hbc = argv.find((a) => !a.startsWith("-"));
  if (hbc === undefined) fail(ErrorCode.E_USAGE, usage, 2, false);
  const only = flagValue(argv, "--only") ?? "components";
  if (only !== "components" && only !== "src") fail(ErrorCode.E_USAGE, `${usage} (--only must be "components" or "src", got ${only})`, 2, false);
  const limitStr = flagValue(argv, "--limit");
  const namesPath = flagValue(argv, "--names");
  await runRenderModulesCore({
    hbc,
    outDir: flagValue(argv, "--out") ?? mkdtempSync(join(tmpdir(), "hbc2js-render-modules-")),
    tier: parseTierFlag(argv, "render-modules"),
    only,
    overwrite: argv.includes("--overwrite"),
    ...(limitStr !== undefined ? { limit: Number(limitStr) } : {}),
    ...(namesPath !== undefined ? { namesPath } : {}),
  });
}

/** Subcommands whose own `--help` `help <command>` forwards to. */
const HELP_COMMANDS: readonly string[] = [
  "export", "setup-vm", "equiv", "decompile", "disasm", "modules", "query", "project", "secrets", "segregate",
  "check-bundle", "privacy-report", "cache", "sizediff", "seams", "trace-prop", "screens", "actions", "init", "mcp-server", "deps", "gate", "sweep",
  "hbcproj", "name", "readability", "render", "render-module", "render-modules", "device", "ui-server",
];

/** Whole-bundle commands: queue on a heavy slot (src/util/heavy-lock.ts, F6),
 *  then re-run with a bigger heap when the bundle needs one (F2), else run
 *  here. Bundles under HBC2JS_HEAVY_MIN_BYTES (default 8 MB, about 2.4 GB of heap) skip the queue. */
function heavyEntry(cmd: string, argv: readonly string[], input: string | undefined, bytesPerByte: number, runHere: () => void, onChildExit: (code: number) => void): void {
  let size = 0;
  try {
    if (input !== undefined) size = statSync(input).size;
  } catch {
    /* the command reports the missing input */
  }
  const minBytes = Number(process.env.HBC2JS_HEAVY_MIN_BYTES ?? 8 * 2 ** 20);
  const slot = input !== undefined && !argv.includes("--no-lock") && size >= minBytes ? acquireHeavySlot({ label: `hbc2js ${cmd} ${input}` }) : null;
  const reexec = maybeReexecForHeap(input, bytesPerByte);
  if (reexec === null) {
    runHere();
    return;
  }
  void reexec.then((code) => {
    slot?.release();
    if (code >= 128) {
      process.stderr.write(
        `hbc2js ${cmd}: the re-run with a larger heap died (exit ${code}${code === 134 ? ", most likely out of memory" : ""}); nothing complete was written. ` +
          `Free memory (or raise the cap with an explicit node --max-old-space-size=<MB>) and run again.\n`,
      );
    }
    onChildExit(code);
  });
}

/** `decompile` / the bare `hbc2js <in.hbc>` form: a whole-bundle text run
 *  queues on the heavy slot and sizes its heap; --fn/--json/--help run here. */
function decompileEntry(argv: readonly string[]): void {
  const a = parseDecompileArgs(argv);
  const whole = !a.help && !a.json && a.scopedFn === undefined && a.input !== undefined;
  const exit = (code: number): void => process.exit(code);
  // R9 (findstr-r3-1214): a scoped run (--fn N, or --json --fn/--module) sizes
  // its own heap too -- from the scoped estimate, without the heavy-slot queue.
  if (!a.help && !whole && a.input !== undefined && (a.scopedFn !== undefined || a.moduleId !== undefined)) {
    const reexec = maybeReexecForHeap(a.input, SCOPED_HEAP_BYTES_PER_BUNDLE_BYTE, SCOPED_HEAP_BASE_BYTES);
    if (reexec !== null) {
      void reexec.then(exit);
      return;
    }
  }
  heavyEntry("decompile", argv, whole ? a.input : undefined, DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, () => runDecompile(argv), exit);
}

export function main(): void {
  const argv = process.argv.slice(2);
  if (argv[0] === "help") {
    process.exitCode = runHelpCmd(argv.slice(1), HELP_COMMANDS);
    return;
  }
  if (argv.length >= 2 && argv[1] === "-h") argv[1] = "--help";
  // `hbc2js <cmd> [...] --help`: that command's usage, options and verbs.
  // `hbcproj <sub> --help` and `name <sub> --help` (e.g. llm-fill) are handled by the group's own
  // per-subcommand help, so only intercept the bare `hbcproj --help` / `name --help`.
  const ownSubHelp = (argv[0] === "hbcproj" || argv[0] === "name") && argv[1] !== undefined && !argv[1].startsWith("-");
  if (!ownSubHelp && argv[0] !== undefined && Object.hasOwn(COMMAND_HELP, argv[0]) && argv.slice(1).some((a) => a === "--help" || a === "-h")) {
    process.stdout.write(`${COMMAND_HELP[argv[0]]}\n`);
    return;
  }
  // tool-ux-r4 F1: the full list was ~32 KB; --help is the short start-here text.
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(shortUsage());
    return;
  }
  if (argv[0] === "--help-all") {
    process.stdout.write(USAGE);
    return;
  }
  if (argv[0] === "info") argv[0] = "--info";
  // decode-cache-1215: `--no-cache` (any command) turns the bundle index cache off.
  for (let i = argv.indexOf("--no-cache"); i >= 0; i = argv.indexOf("--no-cache")) {
    argv.splice(i, 1);
    process.env["HBC2JS_NO_CACHE"] = "1";
  }
  if (argv[0] === "cache") {
    process.exitCode = runCacheCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "setup-vm") {
    process.exitCode = runSetupVm(argv.slice(1));
    return;
  }
  if (argv[0] === "find-callers") {
    process.exitCode = runFindCallers(argv.slice(1));
    return;
  }
  if (argv[0] === "find-string") {
    process.exitCode = runFindString(argv.slice(1));
    return;
  }
  if (argv[0] === "privacy-report") {
    void runPrivacyReportCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "modules") {
    process.exitCode = runModules(argv.slice(1));
    return;
  }
  if (argv[0] === "decompile") {
    decompileEntry(argv.slice(1));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "rewrite") {
    void runReadabilityRewrite(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "review") {
    void runReadabilityReview(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "readability" && argv[1] === "agent") {
    void runReadabilityAgentCmd(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "name" && argv[1] === "llm-fill") {
    void runNameLlmFill(argv.slice(2)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "name") {
    // Every branch of `runNameOverlay` ends in `process.exit`, so the
    // promise is the only thing keeping the loop alive (same shape as
    // `readability rewrite` above).
    void runNameOverlay(argv.slice(1));
    return;
  }
  if (argv[0] === "render") {
    void runRender(argv.slice(1));
    return;
  }
  if (argv[0] === "render-module") {
    void runRenderModuleCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "render-modules") {
    void runRenderModulesCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "query") {
    runQuery(argv.slice(1));
    return;
  }
  if (argv[0] === "project") {
    runProject(argv.slice(1));
    return;
  }
  if (argv[0] === "secrets") {
    runSecrets(argv.slice(1));
    return;
  }
  if (argv[0] === "segregate") {
    process.exitCode = runSegregateCmd(argv.slice(1));
    return;
  }
  if (argv[0] === "export") {
    // Large bundles: re-run once with a heap sized from the bundle
    // (src/util/heap-reexec.ts) instead of OOMing at Node's default.
    const ex = parseExportArgs(argv.slice(1));
    const setCode = (code: number): void => {
      process.exitCode = code;
    };
    heavyEntry("export", argv, ex.help ? undefined : ex.input, 250, () => void runExportCmd(argv.slice(1)).then(setCode), setCode);
    return;
  }
  if (argv[0] === "check-bundle") {
    void runCheckBundleCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "sizediff") {
    void runSizeDiffCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "seams") {
    void runSeamsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "trace-prop") {
    void runTracePropCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "screens") {
    void runScreensCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "actions") {
    void runActionsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "device") {
    process.exitCode = runDevice(argv.slice(1));
    return;
  }
  if (argv[0] === "init") {
    const rest = argv.slice(1);
    heavyEntry("init", rest, initInput(rest), DECOMPILE_HEAP_BYTES_PER_BUNDLE_BYTE, () => {
      process.exitCode = runInit(rest);
    }, (code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "hbcproj") {
    process.exitCode = runHbcproj(argv.slice(1));
    return;
  }
  if (argv[0] === "ui-server") {
    void runUiServer(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "mcp-server") {
    process.exitCode = runMcpServer(argv.slice(1));
    return;
  }
  if (argv[0] === "disasm") {
    runDisasm(argv.slice(1));
    return;
  }
  if (argv[0] === "equiv") {
    // `equiv --boot` decompiles the whole original like export does: same
    // automatic heap re-run, sized for the boot harness (src/util/heap-reexec.ts).
    const ea = parseEquivArgs(argv.slice(1));
    heavyEntry("equiv --boot", argv, ea.boot && !ea.help ? ea.positional[0] : undefined, BOOT_HEAP_BYTES_PER_BUNDLE_BYTE, () => void runEquiv(argv.slice(1)).then((code) => process.exit(code)), (code) => process.exit(code));
    return;
  }
  if (argv[0] === "gate" || argv[0] === "sweep") {
    void runTierCmd(argv[0], argv.slice(1)).then((code) => process.exit(code));
    return;
  }
  if (argv[0] === "deps") {
    // `process.exitCode`, not `process.exit()`: a piped stdout is async in
    // Node, and exiting early truncates `--json` output at the 64 KB pipe
    // buffer (docs/BUGS.md; regression test in tests/gate/cli/deps.test.ts).
    void runDepsCmd(argv.slice(1)).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  // `hbc2js <input.hbc> [out.js]` is the default command; `--info` and the other
  // subcommands keep their existing behaviour (additive, per this milestone's
  // task boundary).
  if (argv.includes("--list-passes")) {
    process.stdout.write(`${describePasses()}\n`);
    return;
  }
  const first = argv[0];
  if (first !== undefined && !first.startsWith("-") && argv.every((a) => a !== "--info")) {
    decompileEntry(argv);
    return;
  }
  const args = parseArgs(argv);

  if (args.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (args.version) {
    if (args.json) {
      process.stdout.write(JSON.stringify(args.evidence ? versionEvidence(versionReply()) : versionReply()) + "\n");
      process.exit(0);
    }
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  runInfo(args);
}
