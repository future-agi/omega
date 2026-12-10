#!/usr/bin/env node
// harness-grading - the promote gate's harness grader process for SWE-bench and Terminal-Bench (C3b 2b2).
//
// After a canary lane the gate grades every SWE patch and every TB2 artifact the lane's runner recorded, and counts only
// those grades (gate-grading.mjs). Their grade runs docker (and, for SWE, the swebench-venv python), which the pure grading
// service never does, so it runs here instead. gate-harness-grading.mjs starts this process as
//   node --frozen-intrinsics <checkout>/rsi/runtime/harness-grading.mjs --base <commit> --manifest <json>
// where <checkout> is a read-only archive of the pinned base commit holding only HARNESS_GRADING_FILES, written from their
// git objects into a fresh temp directory after the lane, and the manifest maps each to its git blob id. The environment
// is the lane's without any NODE_* variable, so nothing is preloaded.
//
// What it loads, and nothing else (a module hook refuses any other file or built-in, and checks every file's git blob id
// against the manifest before Node evaluates it, handing Node the bytes it checked): this entry, swe-verdict.mjs,
// swe-pro-driver.mjs, tb2-verdict.mjs, harness-tasks.mjs, tb2-oom-policy.mjs, tb2-verifier-process-hygiene.mjs. Every one
// is hard-denied by the source-path firewall. Not pinned, and named in the docs: the host's docker, git and the
// swebench-venv python with its docker SDK, which this process runs.
//
// Protocol: stdin is one JSON request { requests: [{ id, kind: "swe"|"tb2", reference, location, artifact, imageId,
// requirePull }], settings: { evalDir, proRepo, python, removeImages: [id] } }. Each request is graded in turn with the
// verdict code the runner's adapters use (sweGradePatch, tb2GradeArtifact); an infra failure is that request's result
// { skipped: true, infra: true, reason } (never a pass or a fail). stdout's last line is { results: [{ id, ok, result |
// error }], harness: { protocol, base, node, execArgv, frozenIntrinsicsFlag, intrinsicsFrozen, modules, builtins } }.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const HARNESS_GRADING_PROTOCOL = "omega-harness-grading/v1";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).split(sep).join("/");
const ALLOWED_BUILTINS = new Set(["node:child_process", "node:crypto", "node:fs", "node:module", "node:os", "node:path", "node:url"]);

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || "") : "";
}
function fail(message) {
  process.stderr.write("[harness-grading] " + message + "\n");
  process.exit(3);
}
function gitBlobId(buffer, idLength) {
  return createHash(idLength === 64 ? "sha256" : "sha1").update("blob " + buffer.length + "\0").update(buffer).digest("hex");
}

const BASE = arg("--base");
let MANIFEST = null;
try { MANIFEST = JSON.parse(arg("--manifest")); } catch {}
if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(BASE)) fail("--base must be a full commit id");
if (!MANIFEST || typeof MANIFEST !== "object" || !MANIFEST[SELF]) fail("--manifest must map every harness grader file to its git blob id");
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
      if (!ALLOWED_BUILTINS.has(url)) throw new Error("harness grader refuses built-in " + url);
      if (!BUILTINS.includes(url)) BUILTINS.push(url);
      return resolved;
    }
    if (!url.startsWith("file:") || !isManifestFile(relativeFileOf(url))) throw new Error("harness grader refuses module " + url);
    return resolved;
  },
  load(url, context, nextLoad) {
    if (url.startsWith("node:")) return nextLoad(url, context);
    const rel = url.startsWith("file:") ? relativeFileOf(url) : null;
    if (!isManifestFile(rel)) throw new Error("harness grader refuses module " + url);
    const source = readFileSync(fileURLToPath(url));
    const blob = gitBlobId(source, String(MANIFEST[rel]).length);
    if (blob !== MANIFEST[rel]) throw new Error("harness grader: " + rel + " is not the pinned base commit's blob");
    LOADED.push({ path: rel, blob });
    return { format: "module", source, shortCircuit: true };
  },
});

const { sweGradePatch } = await import("./swe-verdict.mjs");
const { makeDocker, tb2GradeArtifact, tb2Settings } = await import("./tb2-verdict.mjs");

const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const requests = Array.isArray(input.requests) ? input.requests : [];
const settings = input.settings && typeof input.settings === "object" ? input.settings : {};
const tb2 = tb2Settings(process.env);
const docker = makeDocker(tb2);
const log = (line) => process.stderr.write(String(line) + "\n");
const results = [];
// One grade per request, in order (containers: never in parallel). An infra failure is a skip, never a verdict.
for (const q of requests) {
  const infra = (e) => ({ ok: false, skipped: true, infra: true, reason: String(e && e.message || e).slice(0, 300) });
  try {
    if (q.kind === "swe") {
      if (!q.artifact || q.artifact.kind !== "patch") throw new Error("a SWE artifact is a patch");
      let r;
      try {
        r = sweGradePatch({
          reference: q.reference, patch: q.artifact.patch,
          settings: { env: process.env, python: settings.python, proRepo: settings.proRepo, evalDir: settings.evalDir, dockerhubUser: process.env.SWE_DOCKERHUB_USER || "jefzda",
            platform: process.env.SWE_DOCKER_PLATFORM || "linux/amd64", dockerHost: tb2.dockerHost, limitFile: null, imageId: q.imageId || "", requirePull: q.requirePull === true, log },
        });
      } catch (e) { results.push({ id: q.id, ok: true, result: infra(e) }); continue; }
      results.push({ id: q.id, ok: true, result: { ok: r.ok === true, skipped: false, reason: r.reason, officialMetric: r.officialMetric } });
    } else if (q.kind === "tb2") {
      const testsDir = q.location && q.location.testsDir;
      let r;
      try {
        const ver = docker(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 20000 });
        if (ver.code !== 0) throw new Error("tb2 infra unavailable: docker daemon unreachable");
        r = tb2GradeArtifact({ reference: q.reference, testsDir, artifact: q.artifact, imageId: q.imageId || "", by: "gate", docker, settings: tb2, hooks: { log } });
      } catch (e) { results.push({ id: q.id, ok: true, result: infra(e) }); continue; }
      results.push({ id: q.id, ok: true, result: { ok: r.ok === true, skipped: false, reason: r.reason, graded: r.graded === true } });
    } else {
      results.push({ id: q.id, ok: false, error: "unknown harness kind " + String(q.kind).slice(0, 40) });
    }
  } catch (e) {
    results.push({ id: q.id, ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
}
// The canary's work-container snapshots are removed once graded (the gate passes their ids). Only an image whose every
// name is a snapshot name is removed, so a recorded id that is not a snapshot (a task image, say) is never deleted.
for (const id of Array.isArray(settings.removeImages) ? settings.removeImages : []) {
  if (!/^sha256:[0-9a-f]{64}$/.test(String(id))) continue;
  const tags = docker(["image", "inspect", "--format", "{{json .RepoTags}}", String(id)], { timeoutMs: 30000 });
  let names = [];
  try { names = JSON.parse(String(tags.stdout || "").trim() || "[]"); } catch {}
  if (tags.code === 0 && Array.isArray(names) && names.length && names.every((n) => String(n).startsWith("omega-gate-snapshot/tb2:"))) {
    docker(["image", "rm", "-f", String(id)], { timeoutMs: 120000 });
  }
}
process.stdout.write(JSON.stringify({
  results,
  harness: {
    protocol: HARNESS_GRADING_PROTOCOL,
    base: BASE,
    node: process.version,
    execArgv: process.execArgv.slice(),
    frozenIntrinsicsFlag: process.execArgv.includes("--frozen-intrinsics"),
    intrinsicsFrozen: [Object, Array, String, Number, JSON, Math, RegExp, Function, Promise, Map, Set]
      .every((v) => Object.isFrozen(v) && (!v.prototype || Object.isFrozen(v.prototype))),
    modules: LOADED.map((m) => ({ ...m })),
    builtins: BUILTINS.slice().sort(),
  },
}) + "\n");
