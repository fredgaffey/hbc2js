// auth-gate: reads the MMKV key "session" at boot (via the JSI installer's getStringMMKV; an
// empty read, which is all today's stub host gives, shows the form). A session holding a JWT
// whose client-side exp is still in the future shows Home. The form (email, secureTextEntry
// password, submit) POSTs /api/auth/login; the response token is exp-checked client-side: valid
// -> setStringMMKV("session", token) and Home, expired -> "Session expired". The driver plays the
// host: respond:200:<json> answers the POST (exp 4102444800, valid until 2100). Preset
// __MINI_DRIVE wins (the crawler, or tests supplying an expired token).
// Mutants (one flag each, one observable difference each):
//   always-expired: the exp check rejects every token (Home never reached: expired screen instead)
//   skip-boot-read: the boot read of "session" is skipped (no getStringMMKV record before the sign-in POST)
globalThis.__MINI_DRIVE = globalThis.__MINI_DRIVE || ["type:email:a@b.c", "type:password:pw", "press:submit", 'respond:200:{"token":"eyJhbGciOiJub25lIn0.eyJzdWIiOiJoYmMyanMtdXNlci0xIiwiZXhwIjo0MTAyNDQ0ODAwfQ."}'];
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h, mut = g.__MINI_MUTANT;
  function valid(tok) { return mut === "always-expired" ? false : M.jwtValid(tok); }
  function App(s, set) {
    if (s.phase === "home") return h("View", {}, h("Text", { testID: "home" }, "Home"));
    if (s.phase === "expired") return h("View", {}, h("Text", { testID: "expired" }, "Session expired"));
    return h("View", {},
      h("Text", {}, "Sign in"),
      h("TextInput", { testID: "email", value: s.email || "", onChangeText: function (t) { set({ email: t }); } }),
      h("TextInput", { testID: "password", secureTextEntry: true, value: s.password || "", onChangeText: function (t) { set({ password: t }); } }),
      h("Button", { testID: "submit", onPress: function () {
        M.fetch("/api/auth/login", { method: "POST", body: JSON.stringify({ email: s.email, password: s.password }) }, function (st, body) {
          var tok = JSON.parse(body).token;
          if (!valid(tok)) { set({ phase: "expired" }); return; }
          M.mmkv.set("session", tok);
          set({ phase: "home" });
        });
      } }, "Submit"));
  }
  M.useMount(function (set) {
    var tok = mut === "skip-boot-read" ? undefined : M.mmkv.getString("session");
    if (tok && valid(tok)) set({ phase: "home" });
  });
  M.AppRegistry.registerComponent("AuthGate", function () { return App; });
}, 1, [0]);
__r(1);
