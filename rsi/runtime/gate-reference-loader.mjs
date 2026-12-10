#!/usr/bin/env node
// gate-reference-loader - the promote gate's reference loader process (C3b 2b1, ruling 64 (1)).
//
// After a canary lane the gate builds each task's reference data itself (gate-grading.mjs loadGateReferences). It used to
// do that in a child started from the gate's own files on disk, which the lane's runner can write. This process does it
// instead, started by gate-grading.mjs as
//   node --frozen-intrinsics <checkout>/rsi/runtime/gate-reference-loader.mjs --base <commit> --manifest <json>
// where <checkout> is a read-only archive of the pinned base commit holding only the files of GATE_REFERENCE_LOADER_FILES
// (gate-grading-inputs.mjs), written from their git objects into a fresh temp directory after the lane, and the manifest
// maps each of them to its git blob id at that commit. The environment is the lane's, without NODE_OPTIONS or any other
// NODE_* variable, so nothing is preloaded.
//
// What it loads, and nothing else (a module hook refuses any other file or built-in, and checks every file's git blob id
// against the manifest before Node evaluates it, handing Node the bytes it checked): this entry, gate-grading.mjs,
// gate-grading-inputs.mjs, grading-client.mjs, task-reference.mjs, gaia-adapter.mjs, finance-adapter.mjs,
// finance-figures.mjs, runtime-paths.mjs, harness-tasks.mjs, gate-harness-grading.mjs, and the built-ins below. Every one of
// those files is hard-denied by the source-path firewall (runtime-paths.mjs since the C3b 2b close, ruling 75 (a)).
// finance-adapter.mjs load() also runs the host's Python with pandas, which are not pinned; the gate compares their
// versions with its pre-lane record (gate-grading.mjs, ruling 75 (d)).
//
// Protocol: stdin is one JSON request { tasks, inputs, snapshotDir } (gate-grading.mjs loadReferencesFromRequest); stdout's
// last line is the result { references, missing, financeOptions, inputsChanged?, loader: { protocol, base, node, execArgv,
// frozenIntrinsicsFlag, intrinsicsFrozen, modules: [{ path, blob }], builtins } }. The gate checks `loader` against the
// manifest it wrote and uses the result only when every module is a manifest file at its pinned blob id.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_REFERENCE_LOADER_PROTOCOL = "omega-gate-reference-loader/v1";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).split(sep).join("/");
const ALLOWED_BUILTINS = new Set(["node:child_process", "node:crypto", "node:fs", "node:module", "node:os", "node:path", "node:url"]);

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || "") : "";
}
function fail(message) {
  process.stderr.write("[gate-reference-loader] " + message + "\n");
  process.exit(3);
}
// git's object id for a file's content (sha1 or sha256, matching the id's length).
function gitBlobId(buffer, idLength) {
  return createHash(idLength === 64 ? "sha256" : "sha1").update("blob " + buffer.length + "\0").update(buffer).digest("hex");
}

const BASE = arg("--base");
let MANIFEST = null;
try { MANIFEST = JSON.parse(arg("--manifest")); } catch {}
if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(BASE)) fail("--base must be a full commit id");
if (!MANIFEST || typeof MANIFEST !== "object" || !MANIFEST[SELF]) fail("--manifest must map every loader file to its git blob id");
const selfBlob = gitBlobId(readFileSync(fileURLToPath(import.meta.url)), String(MANIFEST[SELF]).length);
if (selfBlob !== MANIFEST[SELF]) fail("this entry is not the pinned base commit's " + SELF);

const LOADED = [{ path: SELF, blob: selfBlob }];
const BUILTINS = ["node:crypto", "node:fs", "node:module", "node:path", "node:url"];
const isManifestFile = (rel) => !!rel && Object.prototype.hasOwnProperty.call(MANIFEST, rel);
function relativeFileOf(url) {
  const rel = relative(ROOT, fileURLToPath(url)).split(sep).join("/");
  return rel.startsWith("../") || rel.startsWith("/") ? null : rel;
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const url = String(resolved && resolved.url || "");
    if (url.startsWith("node:")) {
      if (!ALLOWED_BUILTINS.has(url)) throw new Error("gate reference loader refuses built-in " + url);
      if (!BUILTINS.includes(url)) BUILTINS.push(url);
      return resolved;
    }
    if (!url.startsWith("file:") || !isManifestFile(relativeFileOf(url))) throw new Error("gate reference loader refuses module " + url);
    return resolved;
  },
  load(url, context, nextLoad) {
    if (url.startsWith("node:")) return nextLoad(url, context);
    const rel = url.startsWith("file:") ? relativeFileOf(url) : null;
    if (!isManifestFile(rel)) throw new Error("gate reference loader refuses module " + url);
    const source = readFileSync(fileURLToPath(url));
    const blob = gitBlobId(source, String(MANIFEST[rel]).length);
    if (blob !== MANIFEST[rel]) throw new Error("gate reference loader: " + rel + " is not the pinned base commit's blob");
    LOADED.push({ path: rel, blob });
    return { format: "module", source, shortCircuit: true };
  },
});

const { loadReferencesFromRequest } = await import("./gate-grading.mjs");
const out = await loadReferencesFromRequest(JSON.parse(readFileSync(0, "utf8") || "{}"));
out.loader = {
  protocol: GATE_REFERENCE_LOADER_PROTOCOL,
  base: BASE,
  node: process.version,
  execArgv: process.execArgv.slice(),
  frozenIntrinsicsFlag: process.execArgv.includes("--frozen-intrinsics"),
  intrinsicsFrozen: [Object, Array, String, Number, JSON, Math, RegExp, Function, Promise, Map, Set]
    .every((v) => Object.isFrozen(v) && (!v.prototype || Object.isFrozen(v.prototype))),
  modules: LOADED.map((m) => ({ ...m })),
  builtins: BUILTINS.slice().sort(),
};
process.stdout.write(JSON.stringify(out) + "\n");
