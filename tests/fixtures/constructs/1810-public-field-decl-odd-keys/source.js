// public-fields: string and numeric keys print as field keys (M3).
class C { "a-b" = 1; 0 = 2; prototype = 3; x = 4; }
var c = new C();
print(Object.keys(c).join(), c["a-b"], c[0], c.prototype);
