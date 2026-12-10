// Harness preload for a sandboxed candidate (r3 choice (b)): the child can open only AF_UNIX stream sockets, so every TCP connect its
// model client makes (undici, node:http, node:net) is turned into a connect to the one unix socket the harness listens on
// (CANARY_MODEL_SOCKET). It is passed as `node --import <this file>` in the launch argv, so the candidate's own code is never changed. A
// provider URL must be plain http (the stub does not speak TLS); the host name is never resolved because no TCP connect is made.
import net from "node:net";

const socketPath = process.env.CANARY_MODEL_SOCKET;
if (typeof socketPath === "string" && socketPath !== "") {
  const connect = net.Socket.prototype.connect;
  const toSocket = (options) => { const { port: _port, host: _host, family: _family, lookup: _lookup, localAddress: _local, localPort: _localPort, ...rest } = options; return { ...rest, path: socketPath }; };
  net.Socket.prototype.connect = function redirected(...args) {
    const first = args[0];
    // net.connect() hands Socket.connect one array of already-normalised arguments ([options, callback], tagged by node): edit it in place.
    if (Array.isArray(first)) {
      if (first[0] !== null && typeof first[0] === "object" && first[0].path === undefined) first[0] = toSocket(first[0]);
      return connect.apply(this, args);
    }
    const callback = typeof args.at(-1) === "function" ? args.at(-1) : undefined;
    if (first !== null && typeof first === "object" && !Array.isArray(first)) {
      if (first.path !== undefined) return connect.apply(this, args);
      return connect.call(this, toSocket(first), ...(callback ? [callback] : []));
    }
    if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) return connect.call(this, { path: socketPath }, ...(callback ? [callback] : []));
    return connect.apply(this, args);
  };
}
