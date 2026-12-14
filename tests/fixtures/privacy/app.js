// Synthetic privacy-report fixture (no app content). Metro-shaped: __d(factory, id, deps).
var modules = {};
function __d(factory, id, deps) { modules[id] = factory; }
function __r(id) { var m = { exports: {} }; modules[id](globalThis, __r, null, null, m, m.exports, []); return m.exports; }
var NativeModules = globalThis.NativeModules || {};
var fetch = globalThis.fetch || function () { return Promise.resolve(); };

// module 0: app code: API calls
__d(function (global, require, _i, _a, module, exports, _d) {
  function loadFeed(token) {
    return fetch("https://api.example-shop.test.com/v2/feed", { headers: { Authorization: token } });
  }
  function ping() {
    return fetch("wss://live.example-shop.test.com/socket");
  }
  exports.loadFeed = loadFeed;
  exports.ping = ping;
}, 0, []);

// module 1: a fake crash-reporting SDK init with a config object literal
__d(function (global, require, _i, _a, module, exports, _d) {
  var config = { dsn: "https://abc123@o42.ingest.sentry.io/77", sendDefaultPii: true, tracesSampleRate: 1 };
  function init() {
    var native = NativeModules.RNSentry;
    if (native) native.initNativeSdk(config);
    return config;
  }
  exports.init = init;
}, 1, []);

// module 2: device id read and sent to a version-check endpoint
__d(function (global, require, _i, _a, module, exports, _d) {
  function checkVersion() {
    var id = NativeModules.RNDeviceInfo.getUniqueId();
    return fetch("https://updates.vendor-cdn.test.net/check?uniqueId=" + id);
  }
  function adInfo() {
    return NativeModules.RNAdvertising.getAdvertisingId();
  }
  exports.checkVersion = checkVersion;
  exports.adInfo = adInfo;
}, 2, []);

// module 3: analytics + a documentation link in an error message
__d(function (global, require, _i, _a, module, exports, _d) {
  function track(ev) {
    return fetch("https://api2.amplitude.com/2/httpapi", { method: "POST", body: JSON.stringify({ event_type: ev }) });
  }
  function warn() {
    throw new Error("Invalid hook call. Hooks can only be called inside of the body of a function component. See https://reactjs.org/link/invalid-hook-call for tips about how to debug and fix this problem.");
  }
  exports.track = track;
  exports.warn = warn;
}, 3, []);

var unusedNote = "https://unused.example-shop.test.com/never-loaded";
__r(0); __r(1); __r(2); __r(3);
