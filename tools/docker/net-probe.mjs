// In-container network probe for the isolation test (T14). Runs plain Node, not through the stub.
// Prints exactly one JSON line. Targets are reserved/documentation names only (RFC 5737 TEST-NET-1
// 192.0.2.1, RFC 6761 .invalid), so no real host is ever contacted, even with a network.
import dns from "node:dns";
import net from "node:net";

const TIMEOUT_MS = 3000;
const TARGET = "192.0.2.1";

const errInfo = (e) => ({ ok: false, code: e && e.code ? String(e.code) : "ERR", message: String((e && e.message) || e) });

const dnsProbe = () =>
  new Promise((res) => {
    const t = setTimeout(() => res({ ok: false, code: "TIMEOUT" }), TIMEOUT_MS);
    dns.lookup("probe.invalid", (e, addr) => {
      clearTimeout(t);
      res(e ? errInfo(e) : { ok: true, address: addr });
    });
  });

const tcpProbe = () =>
  new Promise((res) => {
    const s = net.connect({ host: TARGET, port: 80 });
    const done = (r) => {
      s.destroy();
      res(r);
    };
    s.setTimeout(TIMEOUT_MS, () => done({ ok: false, code: "TIMEOUT" }));
    s.once("connect", () => done({ ok: true }));
    s.once("error", (e) => done(errInfo(e)));
  });

const httpProbe = async () => {
  try {
    const r = await fetch(`http://${TARGET}/`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { ok: true, status: r.status };
  } catch (e) {
    const c = e && e.cause;
    return { ok: false, code: (c && c.code) || (e && e.name) || "ERR", message: String((c && c.message) || (e && e.message) || e) };
  }
};

const [dnsR, tcpR, httpR] = await Promise.all([dnsProbe(), tcpProbe(), httpProbe()]);
console.log(JSON.stringify({ probe: "net-probe/1", target: TARGET, dns: dnsR, tcp: tcpR, http: httpR }));
