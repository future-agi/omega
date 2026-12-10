import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

// A process-local diagnostic guard, NOT an OS/network namespace sandbox.
// Native addons and independent child processes are outside its guarantees.
const installed = Symbol.for('mastra.proof.loopback.guard');
export function installGuard(file = process.env.MASTRA_PROOF_DENIALS) {
  if (globalThis[installed]) return;
  if (!file) throw new Error('SETUP_ERROR: denial record path required');
  const deny = api => {
    // Never record hosts, URLs, headers, credentials, bodies or environment values.
    appendFileSync(file, JSON.stringify({ api, denied: true }) + '\n', { mode: 0o600 });
    throw new Error('External network disabled by model-only proof');
  };
  const loopback = host => ['127.0.0.1', '::1', '[::1]'].includes(String(host));
  const check = (host, api) => { if (!loopback(host)) deny(api); };
  const socketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // Node sometimes passes the result of its private normalizeArgs helper.
    const normalized = Array.isArray(args[0]) ? args[0] : args;
    const first = normalized[0];
    if (typeof first === 'object' && first !== null) {
      if (first.path) deny('net.pipe');
      check(first.host ?? 'localhost', 'net.connect');
    } else if (typeof first === 'number' || /^\d+$/.test(String(first))) {
      check(typeof normalized[1] === 'string' ? normalized[1] : 'localhost', 'net.connect');
    } else deny('net.connect');
    return socketConnect.apply(this, args);
  };
  function requestGuard(original, api) {
    return function (...args) {
      const first = args[0];
      const parsed = typeof first === 'string' || first instanceof URL ? new URL(first) : first;
      const override = typeof args[1] === 'object' ? args[1] : {};
      if (override.socketPath || parsed?.socketPath) deny(api);
      check(override.hostname ?? override.host ?? parsed?.hostname ?? parsed?.host ?? 'localhost', api);
      return original.apply(this, args);
    };
  }
  for (const [module, name] of [[http, 'http'], [https, 'https']]) {
    module.request = requestGuard(module.request, `${name}.request`);
    module.get = function (...args) { const request = module.request(...args); request.end(); return request; };
  }
  const tlsConnect = tls.connect;
  tls.connect = function (...args) {
    const options = typeof args[0] === 'object' ? args[0] :
      typeof args[1] === 'object' ? args[1] : { host: args[1] };
    check(options.host ?? 'localhost', 'tls.connect');
    return tlsConnect.apply(this, args);
  };
  const h2Connect = http2.connect;
  http2.connect = function (authority, ...args) {
    check(new URL(authority).hostname, 'http2.connect');
    return h2Connect.call(this, authority, ...args);
  };
  for (const owner of [dns, dns.promises]) {
    for (const name of Object.keys(owner).filter(name => name === 'lookup' || name === 'reverse' || name.startsWith('resolve'))) {
      if (typeof owner[name] !== 'function') continue;
      const original = owner[name];
      owner[name] = function (host, ...args) { check(host, `dns.${name}`); return original.call(this, host, ...args); };
    }
  }
  dgram.Socket.prototype.send = function () { deny('dgram.send'); };
  dgram.Socket.prototype.connect = function () { deny('dgram.connect'); };
  const fetch = globalThis.fetch;
  globalThis.fetch = function (input, ...args) {
    check(new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname, 'fetch');
    return fetch.call(this, input, ...args);
  };
  if (globalThis.WebSocket) {
    const NativeWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = class extends NativeWebSocket {
      constructor(url, ...args) { check(new URL(url).hostname, 'WebSocket'); super(url, ...args); }
    };
  }
  syncBuiltinESMExports();
  process.env.MASTRA_TELEMETRY_DISABLED = 'true';
  process.env.MASTRA_OFFLINE = 'true';
  globalThis[installed] = true;
}
installGuard();
