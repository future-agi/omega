// This authored fixture has no live provider. Evaluate before any Mastra module.
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";

process.env.MASTRA_TELEMETRY_DISABLED = "true";
process.env.MASTRA_OFFLINE = "true";

// Process-local diagnostic guard, NOT OS/network isolation. Block outbound connections,
// including loopback; an already-listening runtime can still receive its local HTTP calls.
// A swallowed telemetry/network error still makes the next model invocation fail.
let attempts = 0;
function blocked() {
  attempts += 1;
  throw new Error("Authored fixture attempted outbound network access.");
}
net.Socket.prototype.connect = blocked;
net.connect = blocked;
net.createConnection = blocked;
tls.connect = blocked;
http.request = blocked;
http.get = blocked;
https.request = blocked;
https.get = blocked;
dgram.createSocket = blocked;
globalThis.fetch = async () => blocked();
if (typeof globalThis.WebSocket === "function") globalThis.WebSocket = class {
  constructor() { blocked(); }
};
syncBuiltinESMExports();

export function assertNoNetworkAttempts() {
  if (attempts !== 0) throw new Error("Authored fixture observed outbound network access.");
  return attempts;
}
