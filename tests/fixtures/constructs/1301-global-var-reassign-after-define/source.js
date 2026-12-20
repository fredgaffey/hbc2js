// q5-declglobal-1214 (F5b): after the non-configurable declaration, a later
// assignment (bare or through globalThis) is a [[Set]] on the own writable
// data property; it stays non-configurable.
var y;
print(y, "y" in globalThis);
y = 2;
globalThis.y = 3;
print(y, Object.getOwnPropertyDescriptor(globalThis, "y").configurable);
