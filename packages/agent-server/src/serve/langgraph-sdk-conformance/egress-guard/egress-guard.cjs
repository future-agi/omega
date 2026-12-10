// Records every connect attempt; refuses non-loopback destinations.
const net = require("net"), tls = require("tls"), fs = require("fs"), dns = require("dns");
const LOG = process.env.EGRESS_LOG;
const loop = (h) => h === undefined || h === null || /^(localhost|::1|127\.\d+\.\d+\.\d+|::ffff:127\.\d+\.\d+\.\d+)$/.test(String(h).replace(/^\[|\]$/g, ""));
const log = (host, port, ip, verdict) => { try { fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, host: String(host), port, ip: ip ?? null, verdict }) + "\n"); } catch {} };
function argsOf(a) {
  if (a[0] && typeof a[0] === "object" && !Array.isArray(a[0])) return { host: a[0].host ?? (a[0].path ? "unix" : "localhost"), port: a[0].port, unix: !!a[0].path };
  if (typeof a[0] === "string" && isNaN(Number(a[0]))) return { host: "unix", port: null, unix: true };
  return { host: typeof a[1] === "string" ? a[1] : "localhost", port: Number(a[0]), unix: false };
}
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  const x = Array.isArray(a[0]) ? argsOf(a[0]) : argsOf(a);
  if (x.unix) { log("unix", null, null, "allow"); return origConnect.apply(this, a); }
  if (!loop(x.host)) { log(x.host, x.port, null, "REFUSED"); const e = new Error(`egress-guard: refused ${x.host}:${x.port}`); e.code = "EGRESSGUARD"; process.nextTick(() => this.destroy(e)); return this; }
  log(x.host, x.port, "loopback", "allow"); return origConnect.apply(this, a);
};
const origLookup = dns.lookup;
dns.lookup = function (host, ...r) { if (!loop(host)) { const cb = r[r.length - 1]; log(host, null, null, "REFUSED-DNS"); const e = new Error(`egress-guard: refused lookup ${host}`); e.code = "EGRESSGUARD"; if (typeof cb === "function") return process.nextTick(cb, e); } return origLookup.call(this, host, ...r); };
