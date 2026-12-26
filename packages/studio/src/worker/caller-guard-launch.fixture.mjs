// Test worker only (caller-guard B2 parent REDs). It speaks Studio's IPC frames and reports what it was started
// with: argv, execArgv, execPath, environment NAMES with value digests (never raw values), inherited descriptors
// (Linux) and the decoded bootstrap packet. It imports no Studio code and is never a product entry.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

if (process.send === undefined) process.exit(2);
const p = "omega-studio-ipc/1";
const PREFIX = "--omega-studio-bootstrap=";
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

function descriptors() {
  if (process.platform !== "linux") return null;
  const found = {};
  for (const fd of readdirSync("/proc/self/fd")) {
    try { found[fd] = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* the listing's own handle is already closed */ }
  }
  return found;
}

const envDigests = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined).map(([name, value]) => [name, digest(value)]));
const bootstrap = process.argv.slice(2).filter((arg) => arg.startsWith(PREFIX));
let packet = null;
if (bootstrap.length === 1) {
  try { packet = JSON.parse(Buffer.from(bootstrap[0].slice(PREFIX.length), "base64url").toString("utf8")); } catch { packet = "undecodable"; }
}
let planted = null;
try { planted = createRequire(import.meta.url).resolve("caller-guard-planted-module"); } catch { planted = null; }

const report = {
  pid: process.pid, ppid: process.ppid, execPath: process.execPath, execArgv: [...process.execArgv],
  args: process.argv.slice(2).map((arg) => (arg.startsWith(PREFIX) ? PREFIX : arg)), bootstrapCount: bootstrap.length, packet,
  nodeOptions: process.env.NODE_OPTIONS ?? null, envDigests, planted, descriptors: descriptors(), events: []
};
const directory = process.env.CALLER_GUARD_REPORT_DIR;
const file = directory === undefined ? undefined : path.join(directory, `worker-${process.pid}.json`);
// Written beside the report and renamed over it, so a reader polling the directory never sees a half-written file.
const save = () => { if (file !== undefined) { writeFileSync(`${file}.tmp`, JSON.stringify(report)); renameSync(`${file}.tmp`, file); } };
const event = (name, detail) => { report.events.push(detail === undefined ? { name } : { name, detail }); save(); };
save();

const ready = () => {
  event("ready-sent");
  process.send({ p, t: "note", m: "ready", d: { pid: process.pid, node: process.version, inspector: null } });
};
const hold = process.env.CALLER_GUARD_HOLD;
if (hold !== undefined && existsSync(hold)) {
  event("holding");
  const timer = setInterval(() => { if (!existsSync(hold)) { clearInterval(timer); ready(); } }, 20);
} else ready();

// Env reply barrier (C-HOST-CANCEL): while the CALLER_GUARD_HOLD_ENV file exists, an env call is held. It is applied and
// answered when the file is removed, or before any later call is answered: a worker answers its calls in order, as
// worker-main.ts's synchronous env handler does, so a held env reply always leaves before a later shutdown reply.
const holdEnv = process.env.CALLER_GUARD_HOLD_ENV;
const heldEnv = [];
const releaseEnv = () => { for (const answer of heldEnv.splice(0)) answer(); };

process.on("message", (message) => {
  if (message === null || typeof message !== "object" || message.p !== p || message.t !== "call") return;
  releaseEnv();
  const reply = (d) => process.send({ p, t: "ok", id: message.id, d });
  if (message.m === "load") {
    event("load", { typescript: message.d?.typescript ?? null, startup: message.d?.startup ?? null });
    reply({ name: "caller-guard-fixture", root: "/synthetic", source: "workflow", entries: [], secretValues: [], tracing: "off", report });
    return;
  }
  if (message.m === "env") {
    const answer = () => {
      const values = message.d?.values ?? {};
      for (const [name, value] of Object.entries(values)) { if (value === null) delete process.env[name]; else process.env[name] = value; }
      event("env", { names: Object.keys(values).sort(), ...(message.d?.forgotten === undefined ? {} : { forgotten: message.d.forgotten }) });
      reply(null);
    };
    if (holdEnv !== undefined && existsSync(holdEnv)) {
      event("env-holding");
      heldEnv.push(answer);
      const timer = setInterval(() => { if (heldEnv.length === 0 || !existsSync(holdEnv)) { clearInterval(timer); releaseEnv(); } }, 20);
      return;
    }
    answer();
    return;
  }
  if (message.m === "shutdown") {
    event("shutdown");
    // Only when asked (C-FD): proves the worker's stdout is a working pipe the parent reads, without mixing
    // into a harness's own stdout report.
    if (process.env.CALLER_GUARD_STDOUT === "1") process.stdout.write("caller-guard-fixture stdout\n");
    reply({ errors: [] });
    return;
  }
  reply(null);
});
process.on("disconnect", () => process.exit(0));
