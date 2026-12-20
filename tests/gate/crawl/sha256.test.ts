// T04 (crawler build plan DD1): the in-VM SHA-256 (src/crawl/shared/sha256.js) equals node:crypto,
// and every shared/*.js file stays inside the JS subset the Hermes prelude can run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parse } from "@babel/parser";
import { loadShared, sharedPath, sharedGlobalName } from "../../../src/crawl/shared/load.ts";
import type { Sha256Api } from "../../../src/crawl/shared/sha256.js";

const S = loadShared<Sha256Api>("sha256");
const node = (x: string | number[]): string =>
  createHash("sha256").update(typeof x === "string" ? Buffer.from(x, "utf8") : Buffer.from(x)).digest("hex");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("sha256.js: known vectors", () => {
  assert.equal(S.sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(S.sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(S.sha256Hex("a".repeat(1000)), node("a".repeat(1000)));
});

test("sha256.js equals node:crypto on 1000 seeded random inputs (bytes and UTF-16 strings incl. lone surrogates)", () => {
  const rnd = mulberry32(0x1214);
  const edge = [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1100];
  for (let i = 0; i < 1000; i++) {
    const len = i < edge.length ? edge[i]! : Math.floor(rnd() * (rnd() < 0.1 ? 1200 : 150));
    let input: string | number[];
    if (i % 2 === 0) {
      input = Array.from({ length: len }, () => Math.floor(rnd() * 256));
    } else {
      let s = "";
      for (let k = 0; k < len; k++) {
        const r = rnd();
        s += String.fromCharCode(r < 0.6 ? 32 + Math.floor(rnd() * 95) : r < 0.8 ? Math.floor(rnd() * 0x800)
          : r < 0.95 ? Math.floor(rnd() * 0x10000) : 0xd800 + Math.floor(rnd() * 0x800));
      }
      input = s;
      assert.deepEqual(S.utf8Bytes(s), [...Buffer.from(s, "utf8")], `utf8 #${i}`);
    }
    assert.equal(S.sha256Hex(input), node(input), `input #${i} (len ${len})`);
  }
});

const FORBIDDEN_NODES = new Set([
  "ArrowFunctionExpression", "ClassDeclaration", "ClassExpression", "TemplateLiteral", "TaggedTemplateExpression",
  "ForOfStatement", "SpreadElement", "RestElement", "ObjectPattern", "ArrayPattern", "AssignmentPattern",
  "ImportDeclaration", "ExportNamedDeclaration", "ExportDefaultDeclaration", "ExportAllDeclaration", "ImportExpression",
  "AwaitExpression", "YieldExpression", "ObjectMethod", "OptionalMemberExpression", "OptionalCallExpression",
  "BigIntLiteral", "MetaProperty", "Import", "WithStatement",
]);
const FORBIDDEN_IDS = new Set(["require", "module", "exports", "process", "Buffer", "globalThis", "TextEncoder",
  "TextDecoder", "setTimeout", "setImmediate", "queueMicrotask", "console", "Symbol", "Proxy", "Reflect", "Map", "Set",
  "WeakMap", "Promise", "eval", "Function"]);

function violations(src: string): string[] {
  const out: string[] = [];
  if (src.includes("${")) out.push("contains ${");
  const ast = parse(src, { sourceType: "script" });
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown> & { type?: string };
    if (typeof o.type === "string") {
      const at = `${o.type}@${(o["loc"] as { start: { line: number } } | undefined)?.start.line}`;
      if (FORBIDDEN_NODES.has(o.type)) out.push(at);
      if (o.type === "VariableDeclaration" && o["kind"] !== "var") out.push(`${at} ${String(o["kind"])}`);
      if ((o.type === "FunctionDeclaration" || o.type === "FunctionExpression") && (o["async"] || o["generator"])) out.push(`${at} async/generator`);
      if ((o.type === "BinaryExpression" && o["operator"] === "**") || (o.type === "LogicalExpression" && o["operator"] === "??")) out.push(`${at} ${String(o["operator"])}`);
      if (o.type === "Identifier" && FORBIDDEN_IDS.has(o["name"] as string)) out.push(`${at} ${String(o["name"])}`);
      if (o.type === "ObjectProperty" && (o["shorthand"] || o["computed"])) out.push(`${at} shorthand/computed`);
    }
    for (const [k, v] of Object.entries(o)) if (k !== "loc" && k !== "start" && k !== "end") visit(v);
  };
  visit(ast.program);
  const body = ast.program.body;
  const first = body[0];
  const declared = first?.type === "VariableDeclaration" && first.declarations[0]?.id.type === "Identifier" ? first.declarations[0].id.name : null;
  if (body.length !== 1 || declared === null) out.push("must be exactly one `var __hbcCrawl<Name> = (function () {...})();`");
  return out.length ? out : declared ? [declared] : [];
}

test("shared/*.js stay in the Hermes prelude subset (ES5 syntax, no Node APIs, one var export) and run in a bare context", () => {
  const files = readdirSync(sharedPath(".")).filter((f) => f.endsWith(".js"));
  assert.ok(files.includes("tree.js") && files.includes("sha256.js"));
  for (const f of files) {
    const name = f.slice(0, -3);
    const src = readFileSync(sharedPath(f), "utf8");
    assert.deepEqual(violations(src), [sharedGlobalName(name)], f);
    // runs with only ECMAScript built-ins in scope
    const api = runInNewContext(`${src}\n;${sharedGlobalName(name)}`, Object.create(null)) as Record<string, unknown>;
    assert.equal(typeof api, "object", f);
  }
  const bare = runInNewContext(`${readFileSync(sharedPath("sha256.js"), "utf8")}\n;__hbcCrawlSha256.sha256Hex("abc")`, Object.create(null));
  assert.equal(bare, node("abc"));
});
