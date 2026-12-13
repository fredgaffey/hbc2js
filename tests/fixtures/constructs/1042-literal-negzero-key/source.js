// hunt5-1214: a numeric object-literal key -0 is the property name "0"
// (ToPropertyKey), not "-0". hermesc folds it into the key buffer as the
// number -0.
var nk = { [-0]: 'e', 1: 'a', 0.5: 'h' };
print(JSON.stringify(nk), Object.keys(nk).join());
function f(v) { return { [-0]: v, x: 1 }; }
print(JSON.stringify(f(2)));
