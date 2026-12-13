// review-1213: adversarial probes for the switch-chain live-temp raise (merge f6f12738):
// a case constant's register re-read by a later arm, the default, after the chain,
// through fall-through, and inside a loop with continue. All versions agree with node.
function a(tag, l) { switch (tag) { case 1: return 'one' + (l & 2); case 2: return 'two' + (l & 1); case 4: return 'four'; default: return 'd' + (l & 1) + (l & 2) + (l & 4); } }
function b(tag, l) { let x; switch (tag) { case 3: x = 'c'; break; case 5: x = 'e'; break; case 7: x = 'g'; break; default: x = 'z'; } return x + (l & 3) + (l & 5) + (l & 7); }
function c(tag, l) { switch (tag) { case 8: l = l + 1; case 16: return l & 8; case 32: return l & 16; default: return (l & 32) + tag; } }
function d(tag, l) { for (let i = 0; i < 2; i++) { switch (tag) { case 2: l += 3; break; case 3: l += 2; continue; default: l = l * 3; } l = l & 2; } return l; }
function e(tag, l) { switch (tag) { case 'k': return 'k'; case 'm': if (l) return 'mm'; return 'k' + 'm'; case 'n': return l ? 'n' : 'k'; default: return tag === 'k' ? 1 : 'm'; } }
function f(tag, l) { let s = ''; switch (tag) { case 6: s = 'six'; case 9: s += 'nine'; break; case 12: s = 'tw'; break; } return s + (l === 6) + (l === 9) + (l & 12); }
const out = [];
for (const t of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 16, 32, 'k', 'm', 'n', 'x', 0]) for (const l of [0, 1, 6, 9, 15, 63]) out.push([a(t, l), b(t, l), c(t, l), d(t, l), e(t, l), f(t, l)].join('/'));
print(out.join('\n'));
