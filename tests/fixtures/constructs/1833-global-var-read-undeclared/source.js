// global-var-read: a global that is a plain property (never `var`-declared)
// and an undeclared name under `typeof` keep their global-object form; only
// the declared `d` folds.
globalThis.p = 5;
function readP() { return typeof q + "," + typeof p + "," + p; }
var d = 1;
function readD() { return typeof d + d; }
print(readP(), readD());
