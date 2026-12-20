// Fixed text values the crawler types into text inputs (crawler build plan T05; spec-ui-crawler §3.2, AT-3).
// Shared by Node and the Hermes prelude: ES5 subset (checked by tests/gate/crawl/sha256.test.ts).
// The value depends only on the input's type props, never on app text: placeholder, defaultValue and
// value are not read, so no app string can reach a saved sequence.
var __hbcCrawlTextValues = (function () {
  "use strict";
  var TABLE = {
    password: "Hbc2js-Pass-1",
    email: "crawler@example.invalid",
    other: "hbc2js test"
  };

  /** The text to type into a text input with these props. */
  function valueFor(props) {
    if (props && props.secureTextEntry === true) return TABLE.password;
    if (props && props.keyboardType === "email-address") return TABLE.email;
    return TABLE.other;
  }

  return { TABLE: TABLE, valueFor: valueFor };
})();
