// Top-level base and derived classes, each with the `<ctor>.prototype` store
// hermesc emits next to the constructor binding. Once class-recover has
// raised a group, that kept `rN = C.prototype` store carries the same
// class-site origin as the old head; it is not a class head and must not be
// re-read as one (spec 24 section 11: it used to be reported as a phantom
// `group-interrupted` / `no-members` refusal for a class already recovered).
// NOTE: classes are only supported by v98/v99 among the hermesc versions
// this project fetches -- see versions.txt.
class Shape {
  constructor(n) {
    this.n = n;
  }
  area() {
    return 0;
  }
  static unit() {
    return 'unit';
  }
}

class Square extends Shape {
  constructor(n, s) {
    super(n);
    this.s = s;
  }
  area() {
    return this.s * this.s;
  }
}

class Tagged extends Square {
  constructor(s) {
    super('tagged', s);
    this.tag = true;
  }
}

class Plain {
  constructor() {
    this.k = 1;
  }
  get twice() {
    return this.k * 2;
  }
}

var q = new Square('sq', 3);
var t = new Tagged(2);
print(q.n, q.area(), q instanceof Shape);
print(t.n, t.area(), t.tag, t instanceof Square, t instanceof Shape);
print(Shape.unit(), new Shape('x').area());
print(new Plain().twice, Object.getPrototypeOf(Tagged) === Square);
