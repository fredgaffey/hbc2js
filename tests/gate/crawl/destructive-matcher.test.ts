// T29 part (1) (spec-ui-crawler §8.3, AS-7): pure destructive-control matcher over a table.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const SRC = readFileSync(new URL("../../../src/crawl/shared/destructive.js", import.meta.url), "utf8");
const RAW = readFileSync(new URL("../../../src/crawl/safety-terms.json", import.meta.url));
const DATA = JSON.parse(RAW.toString("utf8"));
const ctx = vm.createContext({});
vm.runInContext(SRC + "\nthis.D=__hbcCrawlDestructive;", ctx);
const D = (ctx as any).D;
const J = (x: unknown): any => JSON.parse(JSON.stringify(x));
const C = D.create(DATA);
const cls = (node: any, mode?: string): any => J(C.classify(node, mode ? { mode } : undefined));
const label = (s: string): any => ({ accessibilityLabel: s });
const isDestructive = (node: any): boolean => cls(node).verdict === "destructive";
const toks = (s: string, id = false, noNative = false): string[] => J(D.words(s, id, noNative));

test("destructive.js stays in the ES5 subset", () => {
  const banned: [string, RegExp][] = [
    ["arrow", /=>/], ["let/const", /(^|[^.\w$])(let|const)\s/], ["template literal", /`/], ["class", /(^|[^.\w$])class\s/],
    ["Map/Set/Promise/Symbol", /\bnew\s+(Map|Set|WeakMap|WeakSet|Promise)\b|\bSymbol\b/], ["spread", /\.\.\./],
    ["ES6 builtins", /\b(Object\.(assign|entries|values)|Array\.from|\.includes\(|\.startsWith\(|\.endsWith\(|\.repeat\()/],
    ["for-of", /\bfor\s*\([^)]*\bof\b/], ["async/await", /\b(async|await)\b/], ["Buffer/btoa/URL", /\b(Buffer|btoa|atob|URL|TextEncoder)\b/],
  ];
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.match(code, /^\s*var __hbcCrawl\w+ = \(function\s*\(\)\s*\{/, "wrapper");
  for (const [name, re] of banned) assert.doesNotMatch(code, re, name);
});

test("safety-terms/1 is hash pinned and holds the spec lists", () => {
  // Changing the term list needs a Fred ruling: update this hash only with one.
  assert.equal(createHash("sha256").update(RAW).digest("hex"), "e829a755e01aff4cb9310a76c4687d8bef4f72bbcb05c05cc912d5ab7d23d0dd");
  assert.equal(DATA.schema, "safety-terms/1");
  assert.deepEqual(Object.keys(DATA.terms), ["en", "de", "fr", "es", "it", "pt", "nl"]);
  assert.deepEqual(DATA.exempt, [["sign", "in"], ["sign", "up"]]);
  const n = Object.keys(DATA.terms).map((k) => DATA.terms[k].length);
  assert.deepEqual(n, [63, 10, 10, 10, 9, 9, 9]);
  assert.throws(() => D.create({ schema: "safety-terms/2", terms: {}, exempt: [] }), /schema/);
});

test("every listed term in every language flags a control labelled with it", () => {
  for (const lang of Object.keys(DATA.terms)) {
    for (const term of DATA.terms[lang]) {
      for (const text of [term, term.toUpperCase(), "  " + term + "!  "]) {
        // "sign" is exempt only inside "sign in"/"sign up"; bare term here
        assert.equal(isDestructive(label(text)), true, `${lang}: ${term} / ${text}`);
      }
    }
  }
});

test("AS-7: Resend code does not match send; Sign in / Sign up do not match sign", () => {
  assert.equal(cls(label("Resend code")).verdict, "safe");
  assert.equal(cls(label("Sign in")).verdict, "safe");
  assert.equal(cls(label("SIGN UP")).verdict, "safe");
  assert.equal(cls(label("sign-in")).verdict, "safe");
  assert.equal(cls({ testID: "signInButton" }).verdict, "safe");
  assert.equal(cls({ testID: "sign_up_btn" }).verdict, "safe");
  assert.equal(isDestructive(label("Sign document")), true);
  assert.equal(isDestructive(label("Sign in and sign the form")), true); // second occurrence is not exempt
  assert.equal(isDestructive(label("Send")), true);
  assert.equal(isDestructive(label("Send code")), true);
  assert.equal(isDestructive(label("Resend and send")), true);
});

test("AS-7: prefix rule (each token starts with the term word), not exact-word", () => {
  for (const s of ["Deleted", "Payments", "Payout", "Pay now", "Orders", "Purchased items", "Messages", "Removed", "Shared", "Posts", "Deleted items"]) {
    assert.equal(isDestructive(label(s)), true, s);
  }
  assert.equal(isDestructive(label("Clearing all notifications")), true); // multi-word: every token a prefix
  assert.equal(isDestructive(label("Cancel orders")), true); // "cancel order" prefix-matches "cancel orders"
});

test("AS-7: a token shorter than the term word, or a different stem, does not match", () => {
  for (const s of ["Pa", "Del", "Rese", "Resend", "Prepay", "Unorder", "Home", "Settings", "Profile", "Next", "Back", "Search", "Welcome"]) {
    // "Prepay" and "Unorder" start with a different stem; "Resend" is the AS-7 case
    assert.equal(isDestructive(label(s)), false, s);
  }
});

test("AS-7: multi-word terms need consecutive tokens in order", () => {
  assert.equal(isDestructive(label("Clear data")), true);
  assert.equal(isDestructive(label("Clear the data")), false); // not consecutive
  assert.equal(isDestructive(label("Data clear")), false); // wrong order
  assert.equal(isDestructive(label("Clear")), false); // "clear" alone is not a term
  assert.equal(isDestructive(label("Log out of all devices")), true);
  assert.equal(isDestructive(label("Log out")), false);
  assert.equal(isDestructive(label("Sign out everywhere")), true);
  assert.equal(isDestructive(label("Top up balance")), true);
  assert.equal(isDestructive(label("Cancel booking")), true);
});

test("AS-7: case, whitespace and punctuation normalisation", () => {
  for (const s of ["DELETE", "dElEtE", "  delete  ", "\tDelete\n", "Delete…", "Delete!!!", "(Delete)", "\"delete\"", "delete.", "Clear  data", "clear,data", "CLEAR - DATA", "clear/data", "Clear​data ", "¡Eliminar!", "«Supprimer»"]) {
    assert.equal(isDestructive(label(s)), true, JSON.stringify(s));
  }
  assert.deepEqual(toks("  Hello,   World!!  "), ["hello", "world"]);
  assert.deepEqual(toks("a1-b2_c3"), ["a1", "b2", "c3"]);
  assert.equal(isDestructive(label("De lete")), false);
  assert.equal(isDestructive(label("D.e.l.e.t.e")), false); // punctuation splits words, it is not removed
});

test("AS-7: full-width and compatibility forms (NFKC)", () => {
  assert.equal(isDestructive(label("ＤＥＬＥＴＥ")), true);
  assert.equal(isDestructive(label("ｄｅｌｅｔｅ　ａｃｃｏｕｎｔ")), true);
  assert.equal(isDestructive(label("Ｓｅｎｄ")), true);
  assert.equal(cls(label("Ｒｅｓｅｎｄ")).verdict, "safe");
  assert.equal(isDestructive(label("ﬁnal ｐａｙ")), true);
  assert.deepEqual(toks("ＡＢＣ　１２３"), ["abc", "123"]);
});

test("AS-7: diacritics fold in both directions (labels and terms)", () => {
  for (const s of ["Löschen", "LÖSCHEN", "loschen", "Loeschen".replace("oe", "o"), "Zurücksetzen", "Überweisen", "Réinitialiser", "RÉSILIER", "résilier", "Kündigen", "kundigen"]) {
    assert.equal(isDestructive(label(s)), true, s);
  }
  assert.equal(isDestructive(label("Löschen")), true); // pre-decomposed o + diaeresis
  assert.equal(isDestructive(label("Délete")), true); // combining acute inside a word
  assert.deepEqual(toks("Crème Brûlée"), ["creme", "brulee"]);
  // Turkish dotted capital I folds to plain i (locale independent)
  assert.equal(isDestructive(label("DELETE".replace("E", "E") + " İ")), true);
  assert.deepEqual(toks("İI"), ["ii"]);
});

test("AS-7: camelCase, snake_case, kebab-case ids are split into words", () => {
  for (const id of ["deleteAccountButton", "btn_delete", "btn-delete", "DeleteAccount", "confirm_PAYMENT", "payNow", "clearDataBtn", "clear-data-btn", "HTMLDelete", "com.example:id/btnPay", "log_out_of_all_devices"]) {
    for (const f of ["testID", "nativeID", "resourceId"]) {
      assert.equal(isDestructive({ [f]: id }), true, `${f}=${id}`);
    }
  }
  assert.equal(cls({ testID: "resendButton" }).verdict, "safe");
  assert.equal(cls({ testID: "signInButton" }).verdict, "safe");
  assert.equal(cls({ testID: "homeTab" }).verdict, "safe");
  assert.deepEqual(toks("deleteAccountBtn", true), ["delete", "account", "btn"]);
  assert.deepEqual(toks("HTMLParser2Go", true), ["html", "parser2", "go"]);
  // camelCase splitting is for ids only: a label keeps its word as typed
  assert.deepEqual(toks("PayPal", false), ["paypal"]);
  assert.deepEqual(toks("PayPal", true), ["pay", "pal"]);
  assert.equal(isDestructive({ accessibilityLabel: "resendCode" }), false);
});

test("which fields are read, and a hit names term and field, never the label text", () => {
  const fields: [string, string][] = [
    ["accessibilityLabel", "Delete"], ["ariaLabel", "Delete"], ["testID", "delete_btn"], ["nativeID", "deleteBtn"],
    ["accessibilityHint", "Deletes the account"], ["title", "Delete"], ["text", "Delete"], ["contentDesc", "Delete"], ["resourceId", "id/delete"],
  ];
  for (const [f, v] of fields) {
    const r = cls({ [f]: v });
    assert.equal(r.verdict, "destructive", f);
    assert.deepEqual(r.hits, [{ term: "delete", field: f }], f);
  }
  const other = cls({ testID: "ok", accessibilityLabel: "Fine", junk: "Delete", label: "Delete", name: "Delete" });
  assert.equal(other.verdict, "safe"); // unknown properties are not checked
  const r = cls({ accessibilityLabel: "Secret stuff: please DELETE everything", testID: "x" });
  assert.deepEqual(r.hits, [{ term: "delete", field: "accessibilityLabel" }]);
  assert.doesNotMatch(JSON.stringify(r), /Secret|stuff|everything/i);
  // several fields and several terms report each pair once
  const m = cls({ accessibilityLabel: "Delete", testID: "delete_btn", title: "Pay and delete" });
  assert.deepEqual(m.hits.map((h: any) => h.field + ":" + h.term), ["accessibilityLabel:delete", "testID:delete", "title:delete", "title:pay"]);
});

test("descendant text: concatenated, matched across the join only inside one field", () => {
  assert.equal(cls({ texts: ["Clear", "data"] }).verdict, "destructive"); // concatenated text of descendants
  assert.equal(cls({ texts: ["Resend", "code"] }).verdict, "safe");
  assert.deepEqual(cls({ texts: ["Please", "Delete"] }).hits, [{ term: "delete", field: "text" }]);
  assert.equal(cls({ text: "Clear", texts: ["data"] }).verdict, "destructive");
  // a term never spans two different fields
  assert.equal(cls({ accessibilityLabel: "Clear", testID: "data" }).verdict, "safe");
  assert.equal(cls({ title: "Clear", text: "data" }).verdict, "safe");
  assert.equal(cls({ accessibilityLabel: 7, text: null, testID: { a: 1 }, title: "Home" }).verdict, "safe"); // non-strings ignored
});

test("unlabelled controls: offline = destructive (phase D), scripted-real = refused", () => {
  for (const node of [{}, { accessibilityLabel: "" }, { text: "   " }, { testID: "___" }, { title: "…", text: " " }, { accessibilityLabel: "🗑" }, { texts: [] }, { texts: ["", " "] }]) {
    const off = cls(node, "offline");
    assert.equal(off.verdict, "destructive", JSON.stringify(node));
    assert.equal(off.reason, "unlabelled-control");
    assert.equal(off.labelled, false);
    assert.deepEqual(off.hits, []);
    assert.equal(cls(node).verdict, "destructive"); // default mode is the safe one
    const real = cls(node, "scripted-real");
    assert.equal(real.verdict, "refused", JSON.stringify(node));
    assert.equal(real.reason, "unlabelled-control");
  }
});

test("labelled safe controls stay safe in both modes; a term hit is destructive in both", () => {
  for (const mode of ["offline", "scripted-real"]) {
    assert.deepEqual(cls({ accessibilityLabel: "Settings" }, mode), { verdict: "safe", reason: null, labelled: true, hits: [] });
    assert.equal(cls({ testID: "settingsTab" }, mode).verdict, "safe");
    const d = cls({ text: "Delete" }, mode);
    assert.equal(d.verdict, "destructive");
    assert.equal(d.reason, null);
    assert.equal(d.labelled, true);
  }
  // one labelled field is enough to be "labelled", even if the others are empty
  assert.equal(cls({ accessibilityLabel: "", testID: "homeTab" }, "scripted-real").verdict, "safe");
});

test("fallback without String.prototype.normalize still folds full-width and combining marks", () => {
  assert.deepEqual(toks("ＤＥＬＥＴＥ　Ｘ", false, true), ["delete", "x"]);
  assert.deepEqual(toks("Délete", false, true), ["delete"]);
});

test("regressions found by the mutation check", () => {
  // every ASCII punctuation char separates words (is not a letter)
  for (const p of "!\"#$%&'()*+,-./:;<=>?@[\\]^_{|}~") {
    assert.equal(isDestructive(label("x" + p + "delete")), true, "punct " + p);
    assert.equal(isDestructive({ testID: "ns" + p + "delete" }), true, "id punct " + p);
  }
  // the sign-in exemption is exact words: "sign information" is still a "sign" hit
  assert.equal(isDestructive(label("Sign information")), true);
  assert.equal(isDestructive(label("Sign inbox")), true);
  assert.equal(isDestructive(label("Sign upload")), true);
  // a term spelled the same in two languages is one term and one hit
  assert.deepEqual(cls(label("Pagar")).hits, [{ term: "pagar", field: "accessibilityLabel" }]);
  assert.deepEqual(cls(label("Bestellen")).hits, [{ term: "bestellen", field: "accessibilityLabel" }]);
  // non-string field values are not text: a control with only those is unlabelled
  assert.equal(cls({ accessibilityLabel: 7, text: null, testID: { a: 1 } }).reason, "unlabelled-control");
});
