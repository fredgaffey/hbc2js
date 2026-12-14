// Spec 37 §12.7 E2-AI truth expansion (tools/types/flow-truth.ts): pair decompiled vendored
// functions with their Flow-annotated RN source and resolve Flow types to runtime kinds.
import test from "node:test";
import assert from "node:assert/strict";
import { FlowResolver, cpUpper, effectiveName, flowFunctions, kindString, nameAgreement, pair, truthFor } from "../../../tools/types/flow-truth.ts";

const FILES: Record<string, string> = {
  "/r/node_modules/react-native/Libraries/A/Main.js": `/** @flow */
import type {PressEvent} from '../Types/CoreEventTypes';
import type {Other as Renamed} from './Other';
import typeof Mod from './Other';
import * as React from 'react';
import type {Node} from 'react';
import ReactD from 'react';
import typeof {Other as OtherT} from './Other';
type Box<T> = T | number;
type Local = $ReadOnly<{|x: number|}>;
type Num = Alias2;
type Alias2 = number;
type Loop = Loop2; type Loop2 = Loop;
type Choice = 'a' | 'b';
type Mixed = number | {y: string};
interface Shape { z: number }
class Thing {}
export function onPress(e: PressEvent, n: Num, c: Choice): void {}
function withDefault(a: string, b: number = 1) {}
function withRest(a: string, ...rest: Array<number>) {}
function generic<T>(x: T, y: ?Array<T>, z: $ReadOnlyArray<string>) {}
const arrow = (cb: (x: number) => void, o: Object, f: Function): void => {};
function names(r: Renamed, m: Mod, l: Local, s: Shape, t: Thing, k: $Keys<Local>) {}
function react(n: React.Node, el: React.Element<any>, ct: React.ComponentType<{}>, nn: Node) {}
function loops(l: Loop, m: Mixed, u: Unknown, v: $Values<Local>, i: Local & {w: 1}) {}
function bare(x, y: mixed, z: any, w: $FlowFixMe) {}
function dup(a: number) {}
const o = { dup(a: string) {}, 'quoted'(a: boolean) {} };
class Gen<S> extends Thing {
  constructor(p: string) { super(); }
  value(v: S): number { return 1; }
  get size(): number { return 0; }
  handler = (e: PressEvent): void => {};
}
export default class Def {}
x.assigned = function (q: number) {};
const named = function inner(q: string) {};
function edges(a: ReactD.Node, b: OtherT, c: Box<string>, d: void, e: number | Unknown, f: mixed & {w: 1}, g: number & string, h: $Exact<Choice>, i: Local.Foo) {}
`,
  "/r/node_modules/react-native/Libraries/Types/CoreEventTypes.js": `/** @flow */
export type SyntheticEvent<+T> = $ReadOnly<{|nativeEvent: T|}>;
export type ResponderSyntheticEvent<T> = $ReadOnly<{|...SyntheticEvent<T>|}>;
export type PressEvent = ResponderSyntheticEvent<$ReadOnly<{|x: number|}>>;
`,
  "/r/node_modules/react-native/Libraries/A/Other.js": `/** @flow */
export type {Other} from './Third';
`,
  "/r/node_modules/react-native/Libraries/A/Third.android.js": `/** @flow */
export type Other = string | number;
`,
  "/r/node_modules/react-native/Libraries/A/Third.js": `/** @flow */
export type Other = boolean;
`,
};
const read = (p: string): string | null => FILES[p] ?? null;
const MAIN = "/r/node_modules/react-native/Libraries/A/Main.js";
const fns = flowFunctions(MAIN, FILES[MAIN] as string);
const R = new FlowResolver("/r", read);
const kindsOf = (name: string, arity: number, i: number): string | null => {
  const f = pair(fns, name, arity);
  assert.ok(f, `pair ${name}/${arity}`);
  const k = R.kindsOf(f, i);
  return k === null ? null : kindString(k);
};

test("functions are collected under the name Hermes would give them", () => {
  const byName = (n: string) => fns.filter((f) => f.name === n).map((f) => f.arity);
  assert.deepEqual(byName("onPress"), [3]);
  assert.deepEqual(byName("arrow"), [3]);
  assert.deepEqual(byName("value"), [1]);
  assert.deepEqual(byName("size"), [0]);
  assert.deepEqual(byName("handler"), [1]);
  assert.deepEqual(byName("Gen"), [1]);
  assert.deepEqual(byName("assigned"), [1]);
  assert.deepEqual(byName("inner"), [1]);
  assert.deepEqual(byName("named"), []);
  assert.deepEqual(byName("quoted"), [1]);
  assert.deepEqual(byName("dup").sort(), [1, 1]);
});

test("pairing needs a unique name with matching arity (or arity before defaults/rest)", () => {
  assert.equal(pair(fns, "dup", 1), null);
  assert.equal(pair(fns, "onPress", 2), null);
  assert.equal(pair(fns, "nope", 1), null);
  assert.equal(pair(fns, "withDefault", 2)?.name, "withDefault");
  assert.equal(pair(fns, "withDefault", 1)?.name, "withDefault");
  assert.equal(pair(fns, "withRest", 1)?.name, "withRest");
  assert.equal(pair(fns, "withRest", 2), null);
});

test("Flow types resolve to runtime kinds through aliases, imports and re-exports", () => {
  assert.equal(kindsOf("onPress", 3, 0), "object");
  assert.equal(kindsOf("onPress", 3, 1), "number");
  assert.equal(kindsOf("onPress", 3, 2), "string");
  assert.equal(kindsOf("withDefault", 2, 1), "number");
  assert.equal(kindsOf("generic", 3, 0), "mixed");
  assert.equal(kindsOf("generic", 3, 1), "any[]");
  assert.equal(kindsOf("generic", 3, 2), "any[]");
  assert.equal(kindsOf("arrow", 3, 0), "Function");
  assert.equal(kindsOf("arrow", 3, 1), "object");
  assert.equal(kindsOf("arrow", 3, 2), "Function");
  assert.equal(kindsOf("names", 6, 0), "number|string");
  assert.equal(kindsOf("names", 6, 1), null);
  assert.equal(kindsOf("names", 6, 2), "object");
  assert.equal(kindsOf("names", 6, 3), "object");
  assert.equal(kindsOf("names", 6, 4), "object");
  assert.equal(kindsOf("names", 6, 5), "string");
  assert.equal(kindsOf("react", 4, 0), "any[]|boolean|number|object|string");
  assert.equal(kindsOf("react", 4, 1), "object");
  assert.equal(kindsOf("react", 4, 2), "Function|object");
  assert.equal(kindsOf("react", 4, 3), "any[]|boolean|number|object|string");
  assert.equal(kindsOf("loops", 5, 0), null);
  assert.equal(kindsOf("loops", 5, 1), "number|object");
  assert.equal(kindsOf("loops", 5, 2), null);
  assert.equal(kindsOf("loops", 5, 3), null);
  assert.equal(kindsOf("loops", 5, 4), "object");
  assert.equal(kindsOf("bare", 4, 0), null);
  assert.equal(kindsOf("bare", 4, 1), "mixed");
  assert.equal(kindsOf("bare", 4, 2), "mixed");
  assert.equal(kindsOf("bare", 4, 3), "mixed");
  assert.equal(kindsOf("value", 1, 0), "mixed");
  assert.equal(kindsOf("handler", 1, 0), "object");
  assert.equal(kindsOf("Gen", 1, 0), "string");
  assert.equal(kindsOf("assigned", 1, 0), "number");
  assert.equal(kindsOf("inner", 1, 0), "string");
});

test("edge kinds: default React import, typeof imports, alias params, void, unions/intersections, qualified non-namespaces", () => {
  assert.equal(kindsOf("edges", 9, 0), "any[]|boolean|number|object|string");
  assert.equal(kindsOf("edges", 9, 1), null);
  assert.equal(kindsOf("edges", 9, 2), "mixed");
  assert.equal(kindsOf("edges", 9, 3), "void");
  assert.equal(kindsOf("edges", 9, 4), null);
  assert.equal(kindsOf("edges", 9, 5), "object");
  assert.equal(kindsOf("edges", 9, 6), null);
  assert.equal(kindsOf("edges", 9, 7), "string");
  assert.equal(kindsOf("edges", 9, 8), null);
});

test("truthFor judges AI types against the resolved source kinds", () => {
  const f = pair(fns, "onPress", 3);
  assert.ok(f);
  assert.deepEqual(truthFor(R, f, 0, "object"), { src: "object", verdict: "ok" });
  assert.deepEqual(truthFor(R, f, 0, "Function"), { src: "object", verdict: "wrong" });
  assert.deepEqual(truthFor(R, f, 1, "number | string"), { src: "number", verdict: "ok" });
  assert.deepEqual(truthFor(R, f, 2, "number"), { src: "string", verdict: "wrong" });
  const b = pair(fns, "bare", 4);
  assert.ok(b);
  assert.deepEqual(truthFor(R, b, 0, "number"), { src: null, verdict: "unmeasurable" });
  assert.deepEqual(truthFor(R, b, 1, "number"), { src: "mixed", verdict: "narrow" });
  assert.deepEqual(truthFor(R, b, 9, "number"), { src: null, verdict: "unmeasurable" });
});

test("effectiveName takes the createClass key for value/get/set functions", () => {
  const t = `x = [{key: "render", value: function (a1) {`;
  assert.equal(effectiveName(t, t.indexOf("function"), "value"), "render");
  const g = `{key: 'size', get: function () {`;
  assert.equal(effectiveName(g, g.indexOf("function"), "get"), "size");
  assert.equal(effectiveName(t, t.indexOf("function"), "foo"), "foo");
  const far = `{key: "a", value: 1}, {other: function (a1) {`;
  assert.equal(effectiveName(far, far.indexOf("function"), "value"), "value");
});

test("nameAgreement is the share of decompiled function names found as source identifiers", () => {
  const dec = `function _fn1() {\n  // fn#1 "render"\n}\n{key: "scrollTo", value: function () {\n  // fn#2 "value"\n// fn#3 "ab"\n// fn#4 "_onPress$"\n`;
  assert.equal(nameAgreement(dec, "render() {} scrollTo() {} _onPress$ = 1"), 1);
  assert.equal(nameAgreement(dec, "render() {} scrollToIndex() {} x_onPress$"), 1 / 3);
  assert.equal(nameAgreement(dec, "rendering scrollTo"), 1 / 3);
  assert.equal(nameAgreement(`// fn#1 "value"\n// fn#2 "get"\n// fn#3 "ab"`, "value get ab"), null);
});

test("Clopper-Pearson one-sided upper bound", () => {
  assert.ok(Math.abs(cpUpper(0, 150) - (1 - 0.05 ** (1 / 150))) < 1e-9);
  assert.ok(Math.abs(cpUpper(0, 150) - 0.019773) < 1e-5);
  assert.ok(Math.abs(cpUpper(1, 100) - 0.0465598) < 1e-5);
  assert.ok(Math.abs(cpUpper(2, 300) - 0.0208362) < 1e-5);
  assert.equal(cpUpper(5, 5), 1);
  assert.ok(cpUpper(0, 22) > 0.12 && cpUpper(0, 22) < 0.13);
});
