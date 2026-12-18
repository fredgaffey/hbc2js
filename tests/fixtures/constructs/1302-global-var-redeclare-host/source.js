// q5-declglobal-1214 (F5c): `var` naming an existing host global. The Hermes
// VM's DeclareGlobalVar is defineOwnProperty(global, name, {enumerable: true,
// writable: true, configurable: false}) without a value, with a failure
// swallowed when the property already exists, so a configurable host global
// (`setTimeout`) keeps its value but becomes non-configurable and enumerable.
// VM output is ground truth (v94/v96/v99 agree). `print`/`Math` are avoided:
// hermesc <= v96 elides DeclareGlobalVar for names it knows as builtins.
var setTimeout;
var d = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
print(typeof setTimeout, d.configurable, d.enumerable, d.writable);
