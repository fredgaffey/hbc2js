// Hermes numbers tagged-template sites by their string content, so two
// source sites with identical text share one id and so one frozen template
// object -- in every function of the module (Node gives each site its own
// object; D14: the Hermes VM is the reference, so this fixture is listed in
// KNOWN_DIVERGENT_FIXTURES). The decompiler folded the site inside `site`
// back to a native tagged template but kept the top-level one on the
// `__hbc_b_getTemplateObject` shim, whose cache is its own: two objects.
function tag(s) { return s; }
function site() { return tag`a${1}b`; }
var top = tag`a${2}b`;
print(site() === site(), top === site(), Object.isFrozen(top), top.raw.join("|"));
var other = tag`c${3}d`;
print(other === top, other.raw.join("|"));
