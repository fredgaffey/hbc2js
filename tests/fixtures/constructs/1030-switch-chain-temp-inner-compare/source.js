// hunt4-1214 (switch-chain): an outer switch whose case-constant register is
// compared again inside a case arm against a different value (an inner
// switch on another variable that reuses the constant 1). The raise dropped
// the `r = 1` store as "fed only to compares", but the inner compare is not
// against the outer discriminant, so the arm read an unset register.
function nested(a, b) {
  var r = [];
  sw: switch (a) {
    case 1:
      switch (b) {
        case 1: r.push('11'); break sw;
        default: r.push('1d');
      }
      r.push('after');
    case 2:
      r.push('2');
  }
  return r.join();
}
function mixed(a, b) {
  var out = 0;
  switch (a) {
    case 3:
      if (b === 3) { out = 33; break; }
      out = 30;
    case 4:
      out += 4;
      break;
    case 5:
      out = 5;
  }
  return out;
}
print(nested(1, 1), nested(1, 2), nested(2, 1), nested(3, 1));
print(mixed(3, 3), mixed(3, 1), mixed(4, 3), mixed(5, 5), mixed(6, 3));
