#!/usr/bin/env node
// Private Artifact Registry staging publisher for workflow_dispatch runs in the
// protected `private-staging` environment (GCP Workload Identity Federation OIDC).
// Refuses every public registry (registry.npmjs.org, npm.pkg.github.com, pypi.org, etc.).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PUBLIC_NPM_HOSTS = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "npm.pkg.github.com",
]);

function requireEnv(name) {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new Error(`missing required environment variable: ${name}`);
  return value;
}

function topoOrder(packages) {
  const byName = new Map(packages.map((p) => [p.published, p]));
  const done = new Set();
  const order = [];
  const visit = (pkg, trail = []) => {
    if (done.has(pkg.published)) return;
    if (trail.includes(pkg.published)) {
      throw new Error(`dependency cycle: ${[...trail, pkg.published].join(" -> ")}`);
    }
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      const next = byName.get(dep);
      if (next) visit(next, [...trail, pkg.published]);
    }
    done.add(pkg.published);
    order.push(pkg);
  };
  for (const pkg of packages) visit(pkg);
  return order;
}

function main() {
  const npmUrl = requireEnv("STAGING_NPM_URL");
  const gcpToken = requireEnv("GCP_ACCESS_TOKEN");
  const releaseDir = requireEnv("STAGING_RELEASE_DIR");

  const parsed = new URL(npmUrl);
  if (parsed.protocol !== "https:" || PUBLIC_NPM_HOSTS.has(parsed.hostname)) {
    throw new Error(`refusing non-private npm registry URL: ${npmUrl}`);
  }

  const npmDir = path.join(releaseDir, "npm");
  const manifest = JSON.parse(readFileSync(path.join(npmDir, "MANIFEST.json"), "utf8"));
  const hostPath = `//${parsed.host}${parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`}`;

  const scratch = mkdtempSync(path.join(tmpdir(), "omega-priv-npm-"));
  const npmrc = path.join(scratch, ".npmrc");
  try {
    writeFileSync(npmrc, `@future-agi:registry=${npmUrl}\n${hostPath}:_authToken=${gcpToken}\n`, { mode: 0o600 });
    for (const pkg of topoOrder(manifest.packages)) {
      execFileSync(
        "npm",
        [
          "publish",
          path.join(npmDir, pkg.tarball),
          "--registry",
          npmUrl,
          "--userconfig",
          npmrc,
          "--provenance=false",
          "--ignore-scripts",
        ],
        { stdio: "inherit" },
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main();
