// hunt8-1214 (fixture 1081): an anonymous class expression has the name "".
// class-recover raised it as `rN = class extends B {...}` (a nameless class),
// and an assignment or `let` initialiser of an anonymous class to a plain
// identifier names it after that identifier, so `.name` became the
// decompiler's register name (`r1_2`) instead of "". (A class it does NOT
// raise keeps its synthetic `_fnN` name, the open docs/BUGS.md fn-naming row.)
"use strict";
class B { m() { return "Bm"; } }
function derived() { return (class extends B { m() { return "D" + super.m(); } }); }
function based() { return [class { m() { return 1; } static s() { return 2; } }][0]; }
function cond(flag) { const C = flag ? class { k() { return 1; } } : class { n() { return 0; } }; return C; }
const D = derived();
print("derived", JSON.stringify(D.name), new D().m());
print("based", JSON.stringify(based().name), based().s());
print("cond", JSON.stringify(cond(false).name), new (cond(true))().k());
const Named = class extends B {};
print("named", Named.name);
