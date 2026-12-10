#!/usr/bin/env node
// grading-service - the grading process (C3b step 2a).
//
// The runner (rsi/runtime/omega-org.mjs) loads editable modules, and code in one of them can change built-ins (String,
// Array, JSON ...) at import time. Grading in that process therefore depended on code a self-edit can change. This
// process does the grading instead. The runner's grading client (rsi/runtime/omega-org/grading-client.mjs) starts it:
//   node --frozen-intrinsics <checkout>/rsi/runtime/grading-service.mjs --base <commit> --manifest <json>
// where <checkout> is a read-only archive of the pinned base commit (never the candidate tree) holding only the files
// below, and the manifest maps each of them to its git blob id at that commit.
//
// What it loads, and nothing else (a module hook refuses any other file or built-in, and checks every file's git blob
// id against the manifest before Node evaluates it):
//   rsi/runtime/grading-service.mjs              this entry (the client checks its blob before starting it)
//   rsi/runtime/omega-org/oracle-verdicts.mjs    the oracle router's grade decisions (ARC, GAIA, finance)
//   rsi/runtime/omega-org/benchmark-graders.mjs  the GAIA scorer and the ARC checker
//   rsi/runtime/omega-org/finance-verdict.mjs    the finance grade (official Vals import, opt-in numeric proxy)
//   rsi/runtime/omega-org/finance-figures.mjs    figure parsing used by the finance grade
//   rsi/components/verify-by-execution.mjs       the executed verifier (gold oracles)
// Every one of them is hard-denied by the source-path firewall, so no self-edit can change them, and none of them is
// an editable rsi/components module. The service never calls a model and opens no network connection.
//
// Protocol: one JSON object per line on stdin, one per line on stdout.
//   {op:"hello", id}                                   -> {id, ok, result:{protocol, base, node, frozen..., modules}}
//   {op:"register", handle, reference}                 (no reply) the task's reference data, held only here
//   {op:"grade", id, kind, handle, ...payload}         -> {id, ok, result} (result.referenceMissing when the handle is
//                                                         unknown: the router reports a skip, never a fail)
// The service exits when stdin closes, after it has answered every request it read (the promote gate writes all of its
// requests at once and then closes stdin, rsi/runtime/omega-org/grading-client.mjs runGradingServiceSync).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const GRADING_SERVICE_PROTOCOL = "omega-grading-service/v1";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).split(sep).join("/");
const ALLOWED_BUILTINS = new Set(["node:crypto", "node:fs", "node:module", "node:path", "node:readline", "node:url"]);

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || "") : "";
}
function fail(message) {
  process.stderr.write("[grading-service] " + message + "\n");
  process.exit(3);
}
// git's object id for a file's content (sha1 or sha256, matching the id's length).
function gitBlobId(buffer, idLength) {
  const algo = idLength === 64 ? "sha256" : "sha1";
  return createHash(algo).update("blob " + buffer.length + "\0").update(buffer).digest("hex");
}

const BASE = arg("--base");
let MANIFEST = null;
try { MANIFEST = JSON.parse(arg("--manifest")); } catch {}
if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(BASE)) fail("--base must be a full commit id");
if (!MANIFEST || typeof MANIFEST !== "object" || !MANIFEST[SELF]) fail("--manifest must map every service file to its git blob id");
const selfBlob = gitBlobId(readFileSync(fileURLToPath(import.meta.url)), String(MANIFEST[SELF]).length);
if (selfBlob !== MANIFEST[SELF]) fail("this entry is not the pinned base commit's " + SELF);

// Every module after this point goes through the hook: built-ins on the short list, and files of the manifest whose
// content is the pinned blob (the hook hands Node the bytes it checked, so nothing can change them in between).
const LOADED = [{ path: SELF, blob: selfBlob }];
// The entry's own built-ins (imported above, before the hook existed); the hook adds any other module's.
const BUILTINS = ["node:crypto", "node:fs", "node:module", "node:path", "node:readline", "node:url"];
function relativeFileOf(url) {
  const file = fileURLToPath(url);
  const rel = relative(ROOT, file).split(sep).join("/");
  return rel.startsWith("../") || rel.startsWith("/") ? null : rel;
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const url = String(resolved && resolved.url || "");
    if (url.startsWith("node:")) {
      if (!ALLOWED_BUILTINS.has(url)) throw new Error("grading service refuses built-in " + url);
      if (!BUILTINS.includes(url)) BUILTINS.push(url);
      return resolved;
    }
    const rel = url.startsWith("file:") ? relativeFileOf(url) : null;
    if (!rel || !Object.prototype.hasOwnProperty.call(MANIFEST, rel)) throw new Error("grading service refuses module " + url);
    return resolved;
  },
  load(url, context, nextLoad) {
    if (url.startsWith("node:")) return nextLoad(url, context);
    const rel = url.startsWith("file:") ? relativeFileOf(url) : null;
    if (!rel || !Object.prototype.hasOwnProperty.call(MANIFEST, rel)) throw new Error("grading service refuses module " + url);
    const source = readFileSync(fileURLToPath(url));
    const blob = gitBlobId(source, String(MANIFEST[rel]).length);
    if (blob !== MANIFEST[rel]) throw new Error("grading service: " + rel + " is not the pinned base commit's blob");
    LOADED.push({ path: rel, blob });
    return { format: "module", source, shortCircuit: true };
  },
});

const { GRADE_KINDS, ORACLE_VERDICTS_PROTOCOL } = await import("./omega-org/oracle-verdicts.mjs");

const REFERENCES = new Map();
function referenceDigest(reference) {
  return createHash("sha256").update(JSON.stringify(reference)).digest("hex").slice(0, 16);
}
let refusedRegistrations = 0;

function hello() {
  return {
    protocol: GRADING_SERVICE_PROTOCOL,
    verdictProtocol: ORACLE_VERDICTS_PROTOCOL,
    base: BASE,
    pid: process.pid,
    node: process.version,
    execArgv: process.execArgv.slice(),
    frozenIntrinsicsFlag: process.execArgv.includes("--frozen-intrinsics"),
    intrinsicsFrozen: [Object, Array, String, Number, JSON, Math, RegExp, Function, Promise, Map, Set]
      .every((v) => Object.isFrozen(v) && (!v.prototype || Object.isFrozen(v.prototype))),
    modules: LOADED.map((m) => ({ ...m })),
    builtins: BUILTINS.slice().sort(),
    references: REFERENCES.size,
    refusedRegistrations,
  };
}

async function handle(message) {
  if (message.op === "hello") return hello();
  if (message.op !== "grade") throw new Error("unknown op " + String(message.op).slice(0, 40));
  const decide = Object.prototype.hasOwnProperty.call(GRADE_KINDS, message.kind) ? GRADE_KINDS[message.kind] : null;
  if (!decide) throw new Error("unknown grade kind " + String(message.kind).slice(0, 40));
  const reference = message.handle && REFERENCES.has(message.handle) ? REFERENCES.get(message.handle) : null;
  if (!reference) return { referenceMissing: true, handle: message.handle || null };
  return await decide({ ...message, reference });
}

function reply(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

let inflight = 0;
let closing = false;
function exitWhenDone() {
  if (closing && inflight === 0) process.stdout.write("", () => process.exit(0));
}
process.stdout.on("error", () => process.exit(0));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== "object") return;
  if (message.op === "register") {
    const ref = message.reference;
    const h = String(message.handle || "");
    // The handle names its content (ref:<benchmark>:<id>:<digest>), so a handle always means one reference.
    if (ref && typeof ref === "object" && h.endsWith(":" + referenceDigest(ref)) && !REFERENCES.has(h)) REFERENCES.set(h, ref);
    else if (!REFERENCES.has(h)) refusedRegistrations += 1;
    return;
  }
  inflight += 1;
  Promise.resolve()
    .then(() => handle(message))
    .then((result) => reply({ id: message.id, ok: true, result }))
    .catch((e) => reply({ id: message.id, ok: false, error: String(e && e.message || e).slice(0, 500) }))
    .finally(() => { inflight -= 1; exitWhenDone(); });
});
lines.on("close", () => { closing = true; exitWhenDone(); });
