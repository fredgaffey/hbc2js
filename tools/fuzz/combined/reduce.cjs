// reduce.cjs in.cjs out.cjs : greedy AST statement reducer under ./pred.sh (env V = HBC version).
// Deletes statements / hoists inner blocks anywhere in function bodies (top-level prelude kept).
const path = require("path"), fs = require("fs"), { spawnSync, execSync } = require("child_process");
const root = execSync("git rev-parse --show-toplevel", { cwd: __dirname }).toString().trim();
const parser = require(path.join(root, "node_modules/@babel/parser"));
const gen = require(path.join(root, "node_modules/@babel/generator")).default;
const [inp, out] = process.argv.slice(2);
const cand = path.join(path.dirname(path.resolve(out)), "cand.cjs");
let ast = parser.parse(fs.readFileSync(inp, "utf8"));
let tries = 0;
function test(code) { fs.writeFileSync(cand, code); tries++; return spawnSync(path.join(__dirname, "pred.sh"), [cand], { stdio: "ignore", env: process.env }).status === 0; }
function lists(node, acc, inFn) {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) { node.forEach((n) => lists(n, acc, inFn)); return acc; }
  if (inFn && node.type === "BlockStatement") acc.push(node.body);
  if (inFn && node.type === "SwitchCase") acc.push(node.consequent);
  if (node.type === "ClassBody") acc.push(node.body);
  const f = inFn || /Function|ClassMethod/.test(node.type);
  for (const k of Object.keys(node)) if (!["loc", "start", "end", "extra"].includes(k)) lists(node[k], acc, f);
  return acc;
}
function inner(s) {
  switch (s.type) {
    case "TryStatement": return [s.block.body, s.handler ? s.handler.body.body : null, s.finalizer ? s.finalizer.body : null].filter(Boolean);
    case "LabeledStatement": return s.body.type === "BlockStatement" ? [s.body.body] : [[s.body]];
    case "DoWhileStatement": case "WhileStatement": case "ForStatement": case "ForOfStatement": case "ForInStatement": return s.body.type === "BlockStatement" ? [s.body.body] : [];
    case "IfStatement": return [[s.consequent]];
    case "SwitchStatement": return s.cases.map((c) => c.consequent);
    case "BlockStatement": return [s.body];
    default: return [];
  }
}
if (!test(gen(ast).code)) { console.error("input does not satisfy pred"); process.exit(1); }
let progress = true;
while (progress) {
  progress = false;
  for (const l of lists(ast.program, [], false)) {
    for (let i = 0; i < l.length; i++) {
      const s = l[i];
      if (s.type === "VariableDeclaration" && s.declarations[0].id.name === "r") continue;
      if (/^Return/.test(s.type) && /r\.map/.test(gen(s).code)) continue;
      const alts = [[], ...inner(s)];
      if (s.type === "TryStatement" && s.handler && s.finalizer) alts.push([{ ...s, handler: null }], [{ ...s, finalizer: null }]);
      for (const alt of alts) {
        const save = l.slice();
        l.splice(i, 1, ...alt);
        if (test(gen(ast).code)) { progress = true; fs.writeFileSync(out, gen(ast).code); process.stderr.write(`ok #${tries} ${s.type}\n`); i--; break; }
        l.length = 0; l.push(...save);
      }
    }
  }
}
fs.writeFileSync(out, gen(ast).code);
console.log("tries", tries);
