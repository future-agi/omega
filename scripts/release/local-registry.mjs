// A throwaway private npm registry for proving the release: Verdaccio in a container, bound to
// 127.0.0.1 only, with NO uplinks (nothing it cannot serve from what was published to it, so a missed
// @omega/* specifier or an undeclared third-party dependency fails the install loudly), self-signup off,
// and one htpasswd identity per role: `publisher` may publish, each org identity may only read. Removing
// an org from htpasswd revokes it at once (Verdaccio re-reads the file when it changes): the same
// mechanic as OD-24's "one revocable read identity per admitted org". Verdaccio 6.10's htpasswd reload
// MERGES the file into the users it already knows (verdaccio-htpasswd `Object.assign(this.users, ...)`),
// so deleting a line does not revoke anyone until a restart; revoking therefore overwrites the identity's
// hash with one nobody holds, which takes effect on the next request.
//
// Docker is whatever the caller's environment selects (DOCKER_CONTEXT / DOCKER_HOST). Config files are
// copied into the container (`docker cp`), never bind-mounted.

import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { run, runChecked } from "./lib/npm.mjs";

/** Verdaccio 6.10.4 (published 2026-09-20), pinned by digest. */
export const VERDACCIO_IMAGE = "verdaccio/verdaccio:6.10.4@sha256:43c4067288b050422265407ea2fe747e511fcd0c407a85ec90ab9a326d9400cd";

export function verdaccioConfig({ readers }) {
  const access = ["publisher", ...readers].join(" ");
  return [
    "storage: /verdaccio/storage/data",
    "auth:",
    "  htpasswd:",
    "    file: /verdaccio/storage/htpasswd",
    "    max_users: -1",
    "uplinks: {}",
    "packages:",
    "  '**':",
    `    access: ${access}`,
    "    publish: publisher",
    "    unpublish: publisher",
    "web:",
    "  enable: false",
    "log:",
    "  type: stdout",
    "  format: json",
    "  level: http",
    ""
  ].join("\n");
}

/** htpasswd lines in Apache's {SHA} form (a throwaway loopback registry; never a real credential). */
export function htpasswd(users) {
  return Object.entries(users)
    .map(([user, password]) => `${user}:{SHA}${createHash("sha1").update(password).digest("base64")}`)
    .join("\n")
    .concat("\n");
}

export function newPassword() {
  return randomBytes(18).toString("base64url");
}

async function copyInto(container, name, text, destination) {
  const scratch = await mkdtemp(path.join(tmpdir(), "omega-registry-"));
  try {
    const file = path.join(scratch, name);
    await writeFile(file, text, { mode: 0o644 });
    await runChecked("docker", ["cp", file, `${container}:${destination}`]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function waitForPing(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${url}-/ping`);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`the registry at ${url} did not answer /-/ping within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Start the registry. `users` maps identity -> password ({ publisher, "org-a", "org-b" }).
 * Returns { container, url } with url like http://127.0.0.1:48731/.
 */
export async function startRegistry({ container, port, users, labels = {} }) {
  await run("docker", ["rm", "-f", container]);
  const readers = Object.keys(users).filter((user) => user !== "publisher");
  const labelArgs = Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
  await runChecked("docker", ["create", "--name", container, "-p", `127.0.0.1:${port}:4873`, ...labelArgs, VERDACCIO_IMAGE]);
  await copyInto(container, "config.yaml", verdaccioConfig({ readers }), "/verdaccio/conf/config.yaml");
  await copyInto(container, "htpasswd", htpasswd(users), "/verdaccio/storage/htpasswd");
  await runChecked("docker", ["start", container]);
  const url = `http://127.0.0.1:${port}/`;
  await waitForPing(url);
  return { container, url };
}

/**
 * Revoke identities at once: each one in `revoked` gets a hash nobody holds (see the note above on why
 * deleting the line is not enough), everyone in `users` keeps their password.
 */
export async function revokeRegistryUsers(container, users, revoked) {
  const next = { ...users };
  for (const name of revoked) next[name] = randomBytes(32).toString("base64url");
  await copyInto(container, "htpasswd", htpasswd(next), "/verdaccio/storage/htpasswd");
}

export async function registryLogs(container) {
  const result = await run("docker", ["logs", container]);
  return `${result.stdout}${result.stderr}`;
}

export async function stopRegistry(container) {
  await run("docker", ["rm", "-f", container]);
}
