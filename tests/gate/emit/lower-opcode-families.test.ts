// Opcode disjointness of the lowering families (design split-ast-match-lower
// §3d, slice L2). lowerInstruction in src/emit/lower.ts dispatches to opcode
// families in src/emit/lower-<family>.ts, each returning UNHANDLED when the
// opcode is not its own. The split is a pure move, so the `case "…"` labels and
// the top-level dispatch guards (`X.test(name)`, `X[name]`, `name === "…"`)
// across lower.ts and the family files must equal the pre-split set pinned
// below, and no label may be claimed by two files. The dispatcher calls the
// families in the pre-split source order, which the last test pins. Since L3
// lower.ts is the dispatcher only: every family, including the environment-
// creation and `new`-site head blocks, lives in its own lower-<family>.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const EMIT = join(repoRoot(), "src", "emit");
const BASE_LAYER = new Set(["lower-core.ts", "lower-regs.ts", "lower-plan.ts"]);
const FAMILY_FILES = readdirSync(EMIT).filter((n) => /^lower(-[\w-]+)?\.ts$/.test(n) && !BASE_LAYER.has(n)).sort();
const src = (file: string): string => readFileSync(join(EMIT, file), "utf8");

const caseLabels = (s: string): string[] => [...s.matchAll(/case "(\w+)":/g)].map((m) => m[1]!);
const guards = (s: string): string[] =>
  [...s.matchAll(/^  (?:const \w+ = (\w+)\[name\]|if \((\w+)\.(?:test|has)\(name\)\)|if \(name === "(\w+)"(?: \|\| name === "(\w+)")?\))/gm)].flatMap((m) => m.slice(1).filter((x): x is string => x !== undefined));

// Pinned from lower.ts before the split (lower-l1-1214 @ c8f7133a): 135 labels.
const PINNED_CASES: readonly string[] = [
  "AddEmptyString", "AddOwnPrivateBySym", "Call", "CallBuiltin", "CallBuiltinLong", "CallDirect",
  "CallDirectLongIndex", "CallLong", "CallWithNewTarget", "CallWithNewTargetLong", "Catch", "CoerceThisNS",
  "CompleteGenerator", "Construct", "ConstructLong", "CreateAsyncClosure", "CreateAsyncClosureLongIndex",
  "CreateBaseClass", "CreateBaseClassLongIndex", "CreateClosure", "CreateClosureLongIndex",
  "CreateDerivedClass", "CreateDerivedClassLongIndex", "CreateGenerator", "CreateGeneratorClosure",
  "CreateGeneratorClosureLongIndex", "CreateGeneratorLongIndex", "CreatePrivateName", "CreateRegExp", "Dec",
  "DeclareGlobalVar", "DefineOwnById", "DefineOwnByIdLong", "DefineOwnByIndex", "DefineOwnByIndexL",
  "DefineOwnByVal", "DefineOwnGetterSetterByVal", "DefineOwnInDenseArray", "DefineOwnInDenseArrayL",
  "DelByVal", "DelByValLoose", "DelByValStrict", "DirectEval", "GetArgumentsLength", "GetArgumentsPropByVal",
  "GetArgumentsPropByValLoose", "GetArgumentsPropByValStrict", "GetBuiltinClosure", "GetByIdWithReceiverLong",
  "GetByIndex", "GetByVal", "GetByValWithReceiver", "GetClosureEnvironment", "GetEnvironment",
  "GetGlobalObject", "GetNewTarget", "GetNextPName", "GetOwnBySlotIdx", "GetOwnBySlotIdxLong",
  "GetOwnPrivateBySym", "GetPNameList", "GetParentEnvironment", "Inc", "IteratorBegin", "IteratorClose",
  "IteratorNext", "LoadConstBigInt", "LoadConstBigIntLongIndex", "LoadConstDouble", "LoadConstEmpty",
  "LoadConstFalse", "LoadConstInt", "LoadConstNull", "LoadConstString", "LoadConstStringLongIndex",
  "LoadConstTrue", "LoadConstUInt8", "LoadConstUndefined", "LoadConstZero", "LoadFromEnvironment",
  "LoadFromEnvironmentL", "LoadParam", "LoadParamLong", "LoadParentNoTraps", "LoadThisNS", "Mov", "MovLong",
  "NewArray", "NewArrayWithBuffer", "NewArrayWithBufferLong", "NewFastArray", "NewObject",
  "NewObjectWithBuffer", "NewObjectWithBufferAndParent", "NewObjectWithBufferLong", "NewObjectWithParent",
  "PrivateIsIn", "PutByVal", "PutByValLoose", "PutByValStrict", "PutByValWithReceiver", "PutNewOwnById",
  "PutNewOwnByIdLong", "PutNewOwnByIdShort", "PutNewOwnNEById", "PutNewOwnNEByIdLong", "PutOwnByIndex",
  "PutOwnByIndexL", "PutOwnBySlotIdx", "PutOwnBySlotIdxLong", "PutOwnByVal", "PutOwnGetterSetterByVal",
  "PutOwnPrivateBySym", "ReifyArguments", "ReifyArgumentsLoose", "ReifyArgumentsStrict", "ResumeGenerator",
  "SaveGenerator", "SaveGeneratorLong", "StoreNPToEnvironment", "StoreNPToEnvironmentL", "StoreToEnvironment",
  "StoreToEnvironmentL", "ThrowIfEmpty", "ThrowIfHasRestrictedGlobalProperty", "ThrowIfThisInitialized",
  "ThrowIfUndefined", "ToInt32", "ToNumber", "ToNumeric", "ToPropertyKey", "ToUint32", "TypeOfIs",
  "TypedLoadParent", "TypedStoreParent"
];
const PINNED_GUARDS: readonly string[] = ["BINARY", "CALL_N", "CreateThis", "CreateThisForNew", "CreateThisForSuper", "DELBYID", "GETBYID", "NO_OP", "PUTBYID", "SelectObject", "UNARY"];

function claimedBy(extract: (s: string) => string[]): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const file of FAMILY_FILES) for (const label of extract(src(file))) owners.set(label, [...(owners.get(label) ?? []), file]);
  return owners;
}

test("the opcode family files exist (the scan is not vacuous)", () => {
  for (const f of ["lower.ts", "lower-values.ts", "lower-props.ts", "lower-objects.ts", "lower-env.ts", "lower-closures.ts", "lower-calls.ts", "lower-iteration.ts", "lower-control.ts"]) assert.ok(FAMILY_FILES.includes(f), `missing src/emit/${f}; found ${FAMILY_FILES.join(", ")}`);
});

test("case labels across the lowering families equal the pre-split set, each in exactly one file", () => {
  const owners = claimedBy(caseLabels);
  assert.deepEqual([...owners.keys()].sort(), [...PINNED_CASES].sort());
  const dup = [...owners].filter(([, files]) => files.length > 1).map(([l, files]) => `${l}: ${files.join(", ")}`);
  assert.deepEqual(dup, []);
});

test("top-level dispatch guards across the lowering families equal the pre-split set, each in exactly one file", () => {
  const owners = claimedBy(guards);
  assert.deepEqual([...owners.keys()].sort(), [...PINNED_GUARDS].sort());
  const dup = [...owners].filter(([, files]) => files.length > 1).map(([l, files]) => `${l}: ${files.join(", ")}`);
  assert.deepEqual(dup, []);
});

test("lowerInstruction calls the families in the pre-split source order", () => {
  const calls = [...src("lower.ts").matchAll(/^  if \((lower\w+)\(f, insn, index, plan, out\) !== UNHANDLED\) return;$/gm)].map((m) => m[1]);
  assert.deepEqual(calls, ["lowerEnvCreate", "lowerNewSite", "lowerValues", "lowerProps", "lowerObjects", "lowerEnv", "lowerClosures", "lowerCalls", "lowerIteration", "lowerControl"]);
});
