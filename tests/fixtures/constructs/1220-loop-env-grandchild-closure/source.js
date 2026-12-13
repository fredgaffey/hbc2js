// Three IIFEs nested inside a loop, the innermost creating a closure that
// captures nothing itself but returns a grandchild closure reading every
// level's parameter plus an outer variable mutated after the IIFEs. hermesc
// v98/v99 inline the IIFEs, so each level's environment is created once per
// iteration; the grandchild is created inside the child over the child's own
// closure environment, i.e. its CreateClosure is not in the loop function.
// Every closure must still see its own iteration's values.
function grandchild() {
  var top = "T";
  var fs = [];
  for (var i = 0; i < 2; i++) {
    (function (a) {
      (function (b) {
        (function (c) {
          fs.push(function () { return function () { return top + a + b + c; }; });
        })(b + 1);
      })(a * 10);
    })(i);
    top += "!";
  }
  return fs.map(function (f) { return f()(); }).join();
}
print(grandchild());
