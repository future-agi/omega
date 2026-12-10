// tb2-artifact-paths - shared allowlist for producer-visible TB2 artifacts.
//
// Most Terminal-Bench deliverables live under /app, but service tasks also
// create the artifact under public service roots such as /git and /var/www.
// Keep this allowlist narrow and oracle-free.
import { fileURLToPath } from "node:url";

export const TB2_ARTIFACT_PATHS_PROTOCOL = "omega-tb2-artifact-paths/v0";

export const TB2_DEFAULT_ARTIFACT_PREFIXES = Object.freeze([
  "/app",
  "/git",
  "/var/www",
  "/etc/nginx",
  "/etc/apache2",
  "/etc/lighttpd",
  "/etc/caddy",
]);

function clean(value, max = 600) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

export function normalizeAbsolutePath(path = "") {
  let p = clean(path).replace(/\\/g, "/");
  if (!p) return "";
  if (!p.startsWith("/")) p = "/" + p;
  return p.replace(/\/+/g, "/");
}

export function referencesTb2HiddenOraclePath(path = "") {
  const p = normalizeAbsolutePath(path).toLowerCase();
  return (
    p === "/tests" ||
    p.startsWith("/tests/") ||
    p.startsWith("/logs/verifier") ||
    /(?:^|\/)(?:reward|test_outputs)\.(?:json|txt|py)$/i.test(p) ||
    /(?:^|\/)(?:solution|solve)\.sh$/i.test(p) ||
    p.includes("/solution/")
  );
}

export function tb2DefaultArtifactPrefixes() {
  return [...TB2_DEFAULT_ARTIFACT_PREFIXES];
}

export function safeTb2ArtifactPath(path = "", { prefixes = TB2_DEFAULT_ARTIFACT_PREFIXES } = {}) {
  const p = normalizeAbsolutePath(path);
  if (!p || p.includes("\0") || p.split("/").includes("..")) return "";
  if (referencesTb2HiddenOraclePath(p)) return "";
  const roots = Array.isArray(prefixes) && prefixes.length ? prefixes : TB2_DEFAULT_ARTIFACT_PREFIXES;
  const ok = roots
    .map(normalizeAbsolutePath)
    .filter(Boolean)
    .some((root) => p === root || p.startsWith(root.replace(/\/$/, "") + "/"));
  return ok ? p : "";
}

export function safeTb2ArtifactPaths(paths = [], options = {}) {
  const out = [];
  for (const raw of Array.isArray(paths) ? paths : []) {
    const p = safeTb2ArtifactPath(raw, options);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

export function isTb2ServiceConfigPath(path = "") {
  const p = safeTb2ArtifactPath(path).toLowerCase();
  if (!p) return false;
  return p.startsWith("/git/") ||
    p.startsWith("/etc/nginx/") ||
    p.startsWith("/etc/apache2/") ||
    p.startsWith("/etc/lighttpd/") ||
    p.startsWith("/etc/caddy/");
}

export function isTb2ServiceOutputPath(path = "") {
  const p = safeTb2ArtifactPath(path).toLowerCase();
  return !!p && p.startsWith("/var/www/");
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[tb2-artifact-paths-selftest] FAIL " + name));
  ok("accepts app artifact", safeTb2ArtifactPath("/app/filter.py") === "/app/filter.py");
  ok("accepts git hook artifact", safeTb2ArtifactPath("/git/server/hooks/post-receive") === "/git/server/hooks/post-receive");
  ok("accepts web root artifact", safeTb2ArtifactPath("/var/www/html/index.html") === "/var/www/html/index.html");
  ok("rejects hidden oracle test path", safeTb2ArtifactPath("/tests/test.sh") === "");
  ok("rejects traversal", safeTb2ArtifactPath("/app/../tests/test.sh") === "");
  ok("service config detected", isTb2ServiceConfigPath("/etc/nginx/sites-enabled/default"));
  console.log("[tb2-artifact-paths-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
