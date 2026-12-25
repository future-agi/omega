import { writeFileSync } from "node:fs";
import path from "node:path";

/**
 * A test that starts the whole chat in a process of its own cannot stand in for `fetch` there, and Node before 22.21 does
 * not read the proxy variables. This file is loaded first in that process and in every Node process it starts: a connection
 * that leaves the machine is refused, as by a port where nobody listens, before a byte of it is sent.
 */
const GUARD = `"use strict";
const net = require("node:net");
const connect = net.Socket.prototype.connect;
const local = /^(?:localhost|\\[?::1\\]?|(?:::ffff:)?127(?:\\.\\d{1,3}){3})$/i;
net.Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options =
    typeof first === "object" && first !== null ? first
    : typeof first === "string" && !/^\\d+$/.test(first) ? { path: first }
    : { port: first, host: typeof second === "string" ? second : undefined };
  if (options.path || local.test(options.host ?? "localhost")) return connect.apply(this, args);
  const refused = Object.assign(new Error("connect ECONNREFUSED " + options.host + ":" + options.port), {
    code: "ECONNREFUSED", syscall: "connect", address: options.host, port: Number(options.port),
  });
  process.nextTick(() => this.destroy(refused));
  return this;
};
`;

/** Writes the guard into `dir`; the answer is the `NODE_OPTIONS` of the process to start. */
export function loopbackOnlyNodeOptions(dir: string): string {
  const file = path.join(dir, "loopback-only.cjs");
  writeFileSync(file, GUARD);
  return `--require=${JSON.stringify(file)}`;
}
