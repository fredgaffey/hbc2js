// signed-in: reads AsyncStorage "token" at boot ("Loading" until the store answers); missing
// token shows the sign-in form (email, secureTextEntry password, submit) whose submit POSTs
// /api/session; a token shows Home. The driver plays the host: reply:- (missing) or reply:<token>
// answers the read, respond:200:<json> answers the POST, whose token is then stored.
// Mutants (one flag each, one observable difference each):
//   double-post: submit fires the POST twice (two recorded sendRequest calls instead of one)
//   no-store: a successful sign-in does not write the token (no multiSet call)
globalThis.__MINI_DRIVE = globalThis.__MINI_DRIVE || ["reply:-", "type:email:a@b.c", "type:password:pw", "press:submit", 'respond:200:{"token":"t-1"}'];
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h, mut = g.__MINI_MUTANT;
  function App(s, set) {
    if (s.phase === undefined) return h("View", {}, h("Text", {}, "Loading"));
    if (s.phase === "home") return h("View", {}, h("Text", { testID: "home" }, "Home"));
    return h("View", {},
      h("Text", {}, "Sign in"),
      h("TextInput", { testID: "email", value: s.email || "", onChangeText: function (t) { set({ email: t }); } }),
      h("TextInput", { testID: "password", secureTextEntry: true, value: s.password || "", onChangeText: function (t) { set({ password: t }); } }),
      h("Button", { testID: "submit", onPress: function () {
        var send = function (cb) { M.fetch("/api/session", { method: "POST", body: JSON.stringify({ email: s.email, password: s.password }) }, cb); };
        send(function (st, body) {
          if (mut !== "no-store") M.AsyncStorage.setItem("token", JSON.parse(body).token);
          set({ phase: "home" });
        });
        if (mut === "double-post") send(null);
      } }, "Submit"));
  }
  M.useMount(function (set) { M.AsyncStorage.getItem("token", function (tok) { set({ phase: tok ? "home" : "form" }); }); });
  M.AppRegistry.registerComponent("SignedIn", function () { return App; });
}, 1, [0]);
__r(1);
