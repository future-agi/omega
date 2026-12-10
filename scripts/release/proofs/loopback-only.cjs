// Packaging proof preload: builds/tests may dial loopback only. Also inherited by Node children.
const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { syncBuiltinESMExports } = require('node:module');
const loopback = (host) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(host).toLowerCase());
function check(host) {
  if (host !== undefined && !loopback(host)) throw new Error(`packaging proof: non-loopback connection refused (${host})`);
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) { if (!first.path) check(first.host); }
  else if (typeof args[1] === 'string') check(args[1]);
  return connect.apply(this, args);
};
for (const module of [http, https]) for (const method of ['request', 'get']) {
  const original = module[method];
  module[method] = function (url, ...args) {
    check(typeof url === 'string' || url instanceof URL ? new URL(url).hostname : url?.hostname ?? url?.host);
    return original.call(this, url, ...args);
  };
}
for (const module of [dns, dns.promises]) {
  const original = module.lookup;
  module.lookup = function (host, ...args) { check(host); return original.call(this, host, ...args); };
}
const fetch = globalThis.fetch;
globalThis.fetch = function (input, ...args) { check(new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname); return fetch(input, ...args); };
syncBuiltinESMExports();
