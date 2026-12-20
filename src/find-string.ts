// `hbc2js find-string` core (haiku-exp round 2, R2/R3/R4/R8/R11): which
// functions use each string-table entry, and how; a cached per-bundle index;
// the preview window and the triage tag a hit is printed with.
//
// A "use" is one of:
//   code   an instruction operand names the string (LoadConstString, GetById, ...)
//   array  the string is an element of an array literal buffer (NewArrayWithBuffer*)
//   key    the string is a property name in an object literal key buffer (NewObjectWithBuffer*)
//   value  the string is a property value in an object literal value buffer
// The function credited for a literal-buffer use is the one whose
// NewArrayWithBuffer / NewObjectWithBuffer instruction materialises that
// literal. A string with no use at all (only reachable from a string switch
// table, or dead) is use "none".
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readLiterals } from "./parse/buffers.ts";
import type { HbcModule } from "./parse/types.ts";
import type { DecodedFunction } from "./disasm/decode.ts";

export type UseKind = "code" | "array" | "key" | "value";
export const USE_KINDS: readonly UseKind[] = ["code", "array", "key", "value"];

/** sid -> use kind -> sorted function ids. Only strings with at least one use appear. */
export type StringUses = Map<number, Partial<Record<UseKind, number[]>>>;

export interface StringUseIndex {
  readonly uses: StringUses;
  /** function id -> Metro module id. */
  readonly moduleOfFn: Map<number, number>;
  readonly undecodable: number;
}

type Decode = (mod: HbcModule, f: number) => DecodedFunction;

/** String ids named by a literal run, or [] when the buffer cannot supply `count` values. */
function literalStringIds(buf: Uint8Array, offset: number, count: number, version: number): number[] {
  if (count <= 0) return [];
  try {
    return readLiterals(buf, offset, count, version)
      .values.filter((v) => v.kind === "string")
      .map((v) => (v as { stringId: number }).stringId);
  } catch {
    return [];
  }
}

/** The literal-buffer string uses of one instruction, by kind. */
export function literalUses(mod: HbcModule, name: string, ops: readonly number[]): { kind: UseKind; sid: number }[] {
  const ver = mod.header.version;
  const out: { kind: UseKind; sid: number }[] = [];
  const add = (kind: UseKind, sids: number[]): void => {
    for (const sid of sids) out.push({ kind, sid });
  };
  if (name === "NewArrayWithBuffer" || name === "NewArrayWithBufferLong") {
    // (dest, sizeHint, numElements, bufferOffset)
    add("array", literalStringIds(mod.literalValueBuffer, ops[3]!, ops[2]!, ver));
    return out;
  }
  if (name !== "NewObjectWithBuffer" && name !== "NewObjectWithBufferLong" && name !== "NewObjectWithBufferAndParent") return out;
  let keyOff: number;
  let n: number;
  let valOff: number;
  if (name === "NewObjectWithBufferAndParent" || ops.length === 3) {
    // v>=97: (dest, shapeIdx, valueOffset); v>=98 AndParent: (dest, parent, shapeIdx, valueOffset)
    const shape = mod.shapes[name === "NewObjectWithBufferAndParent" ? ops[2]! : ops[1]!];
    if (shape === undefined) return out;
    keyOff = shape.keyBufferOffset;
    n = shape.numProps;
    valOff = ops[ops.length - 1]!;
  } else {
    // v<=96: (dest, sizeHint, numProps, keyBufferOffset, valueBufferOffset)
    keyOff = ops[3]!;
    n = ops[2]!;
    valOff = ops[4]!;
  }
  add("key", literalStringIds(mod.objKeyBuffer, keyOff, n, ver));
  add("value", literalStringIds(ver >= 97 ? mod.literalValueBuffer : mod.objValueBuffer, valOff, n, ver));
  return out;
}

/** Decodes every function once and records every string use. */
export function buildStringUses(mod: HbcModule, decode: Decode): { uses: StringUses; undecodable: number } {
  const sets = new Map<number, Map<UseKind, Set<number>>>();
  const note = (sid: number, kind: UseKind, f: number): void => {
    let byKind = sets.get(sid);
    if (byKind === undefined) sets.set(sid, (byKind = new Map()));
    let s = byKind.get(kind);
    if (s === undefined) byKind.set(kind, (s = new Set()));
    s.add(f);
  };
  let undecodable = 0;
  for (let f = 0; f < mod.functions.length; f++) {
    let fn: DecodedFunction;
    try {
      fn = decode(mod, f);
    } catch {
      undecodable++;
      continue;
    }
    for (const insn of fn.instructions) {
      for (const op of insn.operands) if (op.role === "string") note(op.value, "code", f);
      if (insn.name.includes("WithBuffer")) {
        for (const u of literalUses(
          mod,
          insn.name,
          insn.operands.map((o) => o.value),
        ))
          note(u.sid, u.kind, f);
      }
    }
  }
  const uses: StringUses = new Map();
  for (const [sid, byKind] of sets) {
    const rec: Partial<Record<UseKind, number[]>> = {};
    for (const k of USE_KINDS) {
      const s = byKind.get(k);
      if (s !== undefined) rec[k] = [...s].sort((a, b) => a - b);
    }
    uses.set(sid, rec);
  }
  return { uses, undecodable };
}

// ---------------------------------------------------------------------------
// R8: per-bundle cache, keyed by the bundle's sha256 and this index format.

/** Bump when the cached shape or the use rules change. */
export const INDEX_FORMAT = 1;

/** `$HBC2JS_CACHE_DIR`, else `$XDG_CACHE_HOME/hbc2js`, else `~/.cache/hbc2js`
 *  (the directory the heavy-run lock and setup-vm already use). */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HBC2JS_CACHE_DIR !== undefined && env.HBC2JS_CACHE_DIR !== "") return env.HBC2JS_CACHE_DIR;
  const base = env.XDG_CACHE_HOME !== undefined && env.XDG_CACHE_HOME !== "" ? env.XDG_CACHE_HOME : join(homedir(), ".cache");
  return join(base, "hbc2js");
}

export function indexCachePath(bytes: Uint8Array, root: string = cacheRoot()): string {
  const sha = createHash("sha256").update(bytes).digest("hex");
  return join(root, "find-string", `${sha}.v${INDEX_FORMAT}.json`);
}

interface CachedIndex {
  readonly format: number;
  readonly undecodable: number;
  readonly uses: [number, Partial<Record<UseKind, number[]>>][];
  readonly moduleOfFn: [number, number][];
}

export function serialiseIndex(ix: StringUseIndex): string {
  const c: CachedIndex = { format: INDEX_FORMAT, undecodable: ix.undecodable, uses: [...ix.uses], moduleOfFn: [...ix.moduleOfFn] };
  return JSON.stringify(c);
}

export function parseIndex(text: string): StringUseIndex | null {
  try {
    const c = JSON.parse(text) as CachedIndex;
    if (c.format !== INDEX_FORMAT || !Array.isArray(c.uses) || !Array.isArray(c.moduleOfFn)) return null;
    return { uses: new Map(c.uses), moduleOfFn: new Map(c.moduleOfFn), undecodable: c.undecodable };
  } catch {
    return null;
  }
}

/** The cached index for `bytes`, or builds it with `build` and stores it.
 *  A cache that cannot be read or written never fails the command. */
export function loadOrBuildIndex(bytes: Uint8Array, build: () => StringUseIndex, opts: { readonly useCache: boolean; readonly root?: string }): { index: StringUseIndex; cached: boolean; path: string | null } {
  if (!opts.useCache) return { index: build(), cached: false, path: null };
  const path = indexCachePath(bytes, opts.root);
  try {
    const hit = parseIndex(readFileSync(path, "utf8"));
    if (hit !== null) return { index: hit, cached: true, path };
  } catch {
    /* miss */
  }
  const index = build();
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, serialiseIndex(index));
    renameSync(tmp, path);
  } catch {
    return { index, cached: false, path: null };
  }
  return { index, cached: false, path };
}

// ---------------------------------------------------------------------------
// R2: preview window; R4: triage; huge literals.

export const PREVIEW_CHARS = 120;
/** Strings longer than this (embedded scripts, HTML, minified libraries) are
 *  collapsed out of the default view. */
export const HUGE_CHARS = 4096;

/** The ~`width`-char window around the first match. `offset` is where the
 *  match starts in `s`; `truncated` says whether the window is the whole string. */
export function previewOf(s: string, re: RegExp, width: number = PREVIEW_CHARS): { text: string; offset: number; truncated: boolean } {
  const m = new RegExp(re.source, re.flags.replace("g", "")).exec(s);
  const offset = m === null ? 0 : m.index;
  if (s.length <= width) return { text: s, offset, truncated: false };
  const matchLen = m === null ? 0 : m[0].length;
  let start = Math.max(0, offset - Math.floor((width - Math.min(matchLen, width)) / 2));
  start = Math.min(start, s.length - width);
  return { text: s.slice(start, start + width), offset, truncated: true };
}

export type TriageTag = "code-used" | "string-only" | "link-or-doc";

const URL_AT = /^[a-z][\w+.-]*:\/\/\S*/i;

/** code-used: a function loads it (any use kind) and it is not a link in prose.
 *  link-or-doc: the match is a URL embedded in longer text (an error message
 *  pointing at docs, a licence header, a help paragraph). string-only: no
 *  function and no literal buffer names it. */
export function triageTag(s: string, offset: number, hasUse: boolean): TriageTag {
  const url = URL_AT.exec(s.slice(offset));
  if (url !== null && url[0].length < s.trim().length && /\s/.test(s)) return "link-or-doc";
  return hasUse ? "code-used" : "string-only";
}

export function useKindsOf(rec: Partial<Record<UseKind, number[]>> | undefined): UseKind[] {
  return rec === undefined ? [] : USE_KINDS.filter((k) => (rec[k]?.length ?? 0) > 0);
}

export function fnsOf(rec: Partial<Record<UseKind, number[]>> | undefined): number[] {
  if (rec === undefined) return [];
  return [...new Set(USE_KINDS.flatMap((k) => rec[k] ?? []))].sort((a, b) => a - b);
}

export interface FindRow {
  readonly sid: number;
  /** The whole string (always in --json; text mode prints `preview` unless --full). */
  readonly string: string;
  readonly length: number;
  /** Where the first match starts in `string`. */
  readonly offset: number;
  readonly preview: string;
  readonly truncated: boolean;
  readonly fns: number[];
  readonly modules: number[];
  readonly use: UseKind[];
  readonly uses: Partial<Record<UseKind, number[]>>;
  readonly tag: TriageTag;
}

export interface HiddenHuge {
  readonly sid: number;
  readonly length: number;
  readonly fns: number[];
}

/** Every string matching `re`, with its uses, preview and tag. Strings over
 *  `huge` chars go to `hidden` unless `all` (R4: embedded scripts and
 *  minified libraries stored as one literal flood the view otherwise). */
export function findRows(count: number, get: (sid: number) => string, re: RegExp, index: StringUseIndex, opts: { readonly all: boolean; readonly huge?: number; readonly width?: number }): { rows: FindRow[]; hidden: HiddenHuge[] } {
  const huge = opts.huge ?? HUGE_CHARS;
  const rows: FindRow[] = [];
  const hidden: HiddenHuge[] = [];
  for (let sid = 0; sid < count; sid++) {
    const s = get(sid);
    if (!re.test(s)) continue;
    const rec = index.uses.get(sid);
    const fns = fnsOf(rec);
    if (s.length > huge && !opts.all) {
      hidden.push({ sid, length: s.length, fns });
      continue;
    }
    const p = previewOf(s, re, opts.width);
    const modules = [...new Set(fns.map((f) => index.moduleOfFn.get(f)).filter((m): m is number => m !== undefined))].sort((a, b) => a - b);
    const use = useKindsOf(rec);
    rows.push({ sid, string: s, length: s.length, offset: p.offset, preview: p.text, truncated: p.truncated, fns, modules, use, uses: rec ?? {}, tag: triageTag(s, p.offset, use.length > 0) });
  }
  return { rows, hidden };
}

/** One text-mode line: `s<sid> <string> fns= modules= use= <tag>`. A preview
 *  that is not the whole string is printed `@<offset>/<length> …"<window>"…`. */
export function formatRow(r: FindRow, full: boolean): string {
  const str = full || !r.truncated ? JSON.stringify(r.string) : `@${r.offset}/${r.length} …${JSON.stringify(r.preview)}…`;
  return `s${r.sid}\t${str}\tfns=${r.fns.join(",") || "-"}\tmodules=${r.modules.join(",") || "-"}\tuse=${r.use.join("+") || "none"}\t${r.tag}`;
}
