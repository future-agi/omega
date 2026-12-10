#!/usr/bin/env node
// Publish a built release (build-release.mjs output) to a registry this pipeline is allowed to use:
// a registry on this machine (loopback), or a private channel named in release/distribution.json
// (channel.privateHosts, empty until OD-24 is decided). Public registries are refused outright: the
// public publish, and signing, belong to the launch gate, and nothing in this script can do them.
//
//   OMEGA_PUBLISH_AUTH=<user>:<password> node scripts/release/publish-local.mjs \
//     --dir <release>/npm --registry http://127.0.0.1:48731/
//
// The credential comes only from the environment (OMEGA_PUBLISH_AUTH for basic auth, or
// OMEGA_PUBLISH_TOKEN for a bearer token), never from argv. Each tarball's SHA-512 is checked against
// MANIFEST.json before it is sent, packages go out in dependency order, and after each publish the
// registry's own `dist.integrity` must equal the one npm computed at pack time.
//
// The guard binds the registry npm actually uses, not only the flag: npm runs in an isolated home (no
// user, global or project .npmrc of the caller's can apply, whatever directory this is started from),
// the scope's registry is passed on the command line as well as `--registry` (a scoped package goes
// to `<scope>:registry`, which beats `--registry`), and npm's own resolved value is read back and
// must equal the approved URL before the first tarball is sent.

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, loadDistribution, npmScope, registryVerdict } from "./coordinates.mjs";
import { isolatedNpmEnv, npmCommand, run, runChecked } from "./lib/npm.mjs";

/** Order packages so each one's dependencies are published before it. */
export function publishOrder(packages) {
  const byName = new Map(packages.map((entry) => [entry.published, entry]));
  const done = new Set();
  const order = [];
  const visit = (entry, trail = []) => {
    if (done.has(entry.published)) return;
    if (trail.includes(entry.published)) throw new Error(`dependency cycle: ${[...trail, entry.published].join(" -> ")}`);
    for (const dependency of Object.keys(entry.dependencies ?? {})) {
      const next = byName.get(dependency);
      if (next === undefined) throw new Error(`${entry.published} depends on ${dependency}, which is not in this release`);
      visit(next, [...trail, entry.published]);
    }
    done.add(entry.published);
    order.push(entry);
  };
  for (const entry of packages) visit(entry);
  return order;
}

/** The npmrc credential line for `registry`, from the environment only. */
export function credentialLine(registry, env = process.env) {
  const url = new URL(registry);
  const key = `//${url.host}${url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`}`;
  if (env.OMEGA_PUBLISH_TOKEN) return `${key}:_authToken=${env.OMEGA_PUBLISH_TOKEN}`;
  if (env.OMEGA_PUBLISH_AUTH) {
    if (!env.OMEGA_PUBLISH_AUTH.includes(":")) throw new Error("OMEGA_PUBLISH_AUTH must be <user>:<password>");
    return `${key}:_auth=${Buffer.from(env.OMEGA_PUBLISH_AUTH).toString("base64")}`;
  }
  throw new Error("set OMEGA_PUBLISH_AUTH=<user>:<password> or OMEGA_PUBLISH_TOKEN; credentials are never read from argv");
}

/** The npm arguments that pin every registry npm could pick for this release to `registry`. */
export function registryArgs(dist, registry) {
  return ["--registry", registry, `--${npmScope(dist)}:registry=${registry}`];
}

export async function publishRelease({ dir, registry, config = DISTRIBUTION_FILE, tag = "latest", env = process.env }) {
  const dist = loadDistribution(config);
  const verdict = registryVerdict(dist, registry);
  if (!verdict.allowed) throw new Error(`refusing to publish to ${registry}: ${verdict.reason}`);
  const manifest = JSON.parse(await readFile(path.join(dir, "MANIFEST.json"), "utf8"));
  if (JSON.stringify(manifest.names) !== JSON.stringify(dist.names)) {
    throw new Error(`MANIFEST.json was built for ${JSON.stringify(manifest.names)}, the config says ${JSON.stringify(dist.names)}`);
  }
  const home = await mkdtemp(path.join(tmpdir(), "omega-publish-"));
  const published = [];
  try {
    const npmEnv = await isolatedNpmEnv(home, [credentialLine(registry, env)]);
    const pinned = registryArgs(dist, registry);
    const options = { env: npmEnv, cwd: home };
    for (const key of ["registry", `${npmScope(dist)}:registry`]) {
      const resolved = (await runChecked(npmCommand(), ["config", "get", key, ...pinned], options)).stdout.trim();
      if (resolved !== registry) throw new Error(`refusing to publish: npm resolves ${key} to ${resolved}, not the approved ${registry}`);
    }
    for (const entry of publishOrder(manifest.packages)) {
      const tarball = path.resolve(dir, entry.tarball); // npm runs in the isolated home, so never relative
      const sha512 = createHash("sha512").update(await readFile(tarball)).digest("hex");
      if (sha512 !== entry.sha512) throw new Error(`${entry.tarball} does not match MANIFEST.json (sha512 ${sha512.slice(0, 16)} != ${entry.sha512.slice(0, 16)})`);
      await runChecked(npmCommand(), ["publish", tarball, ...pinned, "--tag", tag, "--ignore-scripts", "--provenance=false"], options);
      const view = await run(npmCommand(), ["view", `${entry.published}@${entry.version}`, "dist.integrity", ...pinned], options);
      const served = view.stdout.trim();
      if (served !== entry.integrity) throw new Error(`${entry.published}@${entry.version}: the registry serves ${served || "nothing"}, packed ${entry.integrity}`);
      published.push({ name: entry.published, version: entry.version, integrity: served });
    }
    return { registry, kind: verdict.kind, tag, published };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { dir: { type: "string" }, registry: { type: "string" }, config: { type: "string" }, tag: { type: "string" }, receipt: { type: "string" } } });
  if (!values.dir || !values.registry) {
    process.stderr.write("usage: publish-local.mjs --dir <release>/npm --registry <url> [--tag <tag>] [--receipt <file>]\n");
    process.exit(2);
  }
  const result = await publishRelease({ dir: path.resolve(values.dir), registry: values.registry, config: values.config ?? DISTRIBUTION_FILE, tag: values.tag ?? "latest" });
  for (const entry of result.published) process.stdout.write(`published ${entry.name}@${entry.version} to ${result.registry} (${result.kind}); served integrity matches\n`);
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`publish-local failed: ${error.message}\n`);
    process.exit(1);
  });
}
