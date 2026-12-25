// Preload for the spec-34 offline test: records and refuses every connection,
// DNS lookup and fetch, into the file named by HBC2JS_NET_LOG.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const refuse = (name) => () => {
  appendFileSync(process.env.HBC2JS_NET_LOG, `${name}\n`);
  throw new Error(`${name} is forbidden in machine-contract mode`);
};
globalThis.fetch = refuse("fetch");
const net = require("node:net");
net.Socket.prototype.connect = refuse("net.connect");
for (const m of ["node:http", "node:https"]) {
  const mod = require(m);
  for (const k of ["request", "get"]) mod[k] = refuse(`${m}.${k}`);
}
require("node:http2").connect = refuse("http2.connect");
require("node:dgram").createSocket = refuse("dgram.createSocket");
const dns = require("node:dns");
for (const k of ["lookup", "resolve"]) {
  dns[k] = refuse(`dns.${k}`);
  dns.promises[k] = refuse(`dns.promises.${k}`);
}
syncBuiltinESMExports();
