// Test worker and import sentinel only. Not an operator sink or authentication source.
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";

if (process.argv[1] !== fileURLToPath(import.meta.url)) throw Object.assign(new Error("imported"), { name: "J06UserConfigImportedError" });
const p = "omega-studio-ipc/1";
const carrierFlag = process.argv[2] === "--studio-observation-fd4";
let socket;
let config;
let identity;
let sequence = 0;
let bytes = Buffer.alloc(0);
let ending;
let endingId;
const acks = new Set();
const returns = new Set();
const ready = () => process.send({ p, t: "note", m: "ready", d: { pid: process.pid, node: process.version, inspector: null } });
function send(kind, payload) {
  const record = { schema: "j06-carrier/v1", kind, attemptId: config.attemptId, channelId: config.channelId,
    identity, sequence: ++sequence, payload };
  const body = Buffer.from(JSON.stringify(record)); const header = Buffer.alloc(4); header.writeUInt32BE(body.length);
  socket.write(Buffer.concat([header, body]));
}
if (carrierFlag) {
  config = JSON.parse(process.argv[3]);
  const stat = readFileSync("/proc/self/stat", "utf8");
  const birth = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  identity = { role: "worker", pid: process.pid, ppid: process.ppid, generation: config.generation,
    executableSha256: config.executableSha256, osBirth: `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${birth}` };
  socket = new Socket({ fd: 4, readable: true, writable: true });
  socket.on("error", () => process.exit(3));
  socket.on("data", (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32BE()) {
      const size = bytes.readUInt32BE(); const record = JSON.parse(bytes.subarray(4, size + 4)); bytes = bytes.subarray(size + 4);
      if (record.kind === "ACK") acks.add(record.payload.sourceSequence);
      if (record.kind === "OBSERVATION_RETURN") returns.add(record.payload.sourceSequence);
      if (acks.has(1) && returns.delete(1)) ready();
      if (ending !== undefined && acks.has(ending) && returns.delete(ending)) socket.end();
    }
  });
  socket.on("end", () => { if (endingId !== undefined) process.send({ p, t: "ok", id: endingId, d: { errors: [] } }); });
  send("START", { observerSha256: config.observerSha256, beforeUserConfigImport: true });
} else ready();
process.on("message", (message) => {
  if (message.p !== p || message.t !== "call") return;
  if (message.m === "load") process.send({ p, t: "ok", id: message.id, d: { name: "carrier-fixture", root: "/synthetic",
    source: { kind: "workflow" }, entries: [], secretValues: [], tracing: "off", carrierFlag, ipcProtocol: p } });
  else if (message.m === "shutdown" && socket !== undefined) {
    endingId = message.id; ending = sequence + 1; send("END", { lastDataSequence: sequence });
  } else process.send({ p, t: "ok", id: message.id, d: message.m === "shutdown" ? { errors: [] } : null });
});
process.on("disconnect", () => process.exit(0));
