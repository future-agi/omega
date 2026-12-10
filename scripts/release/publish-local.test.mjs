import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDistribution, npmScope } from "./coordinates.mjs";
import { PUBLIC_NPM_REGISTRY } from "../ci/publish/plan.mjs";
import { isolatedNpmEnv, npmCommand, runChecked } from "./lib/npm.mjs";
import { htpasswd, verdaccioConfig, VERDACCIO_IMAGE } from "./local-registry.mjs";
import { credentialLine, publishOrder, publishRelease, registryArgs } from "./publish-local.mjs";
import { parseRequests } from "./registry-proof.mjs";

const dist = loadDistribution();

test("packages publish after the packages they depend on", () => {
  const order = publishOrder([
    { published: "cli", dependencies: {} },
    { published: "sdk", dependencies: { core: "1" } },
    { published: "core", dependencies: { memory: "1" } },
    { published: "memory" }
  ]).map((entry) => entry.published);
  assert.ok(order.indexOf("memory") < order.indexOf("core") && order.indexOf("core") < order.indexOf("sdk"), order.join(","));
  assert.throws(() => publishOrder([{ published: "a", dependencies: { b: "1" } }, { published: "b", dependencies: { a: "1" } }]), /cycle/);
  assert.throws(() => publishOrder([{ published: "a", dependencies: { gone: "1" } }]), /not in this release/);
});

test("the credential comes from the environment only, scoped to the registry host", () => {
  assert.equal(credentialLine("http://127.0.0.1:4873/", { OMEGA_PUBLISH_TOKEN: "t0k" }), "//127.0.0.1:4873/:_authToken=t0k");
  assert.equal(credentialLine("http://127.0.0.1:4873/", { OMEGA_PUBLISH_AUTH: "u:p" }), `//127.0.0.1:4873/:_auth=${Buffer.from("u:p").toString("base64")}`);
  assert.throws(() => credentialLine("http://127.0.0.1:4873/", {}), /never read from argv/);
  assert.throws(() => credentialLine("http://127.0.0.1:4873/", { OMEGA_PUBLISH_AUTH: "nopassword" }), /<user>:<password>/);
});

test("a public registry is refused before anything is read or sent", async () => {
  for (const registry of ["https://registry.npmjs.org/", "https://registry.yarnpkg.com/", "https://npm.pkg.github.com/"]) {
    await assert.rejects(publishRelease({ dir: "/nonexistent", registry, env: { OMEGA_PUBLISH_AUTH: "u:p" } }), /refusing to publish/, registry);
  }
});

test("a tarball that does not match MANIFEST.json is refused, and so is a MANIFEST built for other names", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-publish-test-"));
  try {
    await writeFile(path.join(dir, "a.tgz"), "not the packed bytes");
    const manifest = { names: dist.names, packages: [{ published: "@future-agi/omega", version: "0.0.1", tarball: "a.tgz", sha512: "00".repeat(64), dependencies: {} }] };
    await writeFile(path.join(dir, "MANIFEST.json"), JSON.stringify(manifest));
    await assert.rejects(publishRelease({ dir, registry: "http://127.0.0.1:9/", env: { OMEGA_PUBLISH_AUTH: "u:p" } }), /does not match MANIFEST\.json/);
    await writeFile(path.join(dir, "MANIFEST.json"), JSON.stringify({ ...manifest, names: { npm: "@other/x", pypi: "x" } }));
    await assert.rejects(publishRelease({ dir, registry: "http://127.0.0.1:9/", env: { OMEGA_PUBLISH_AUTH: "u:p" } }), /was built for/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the proving registry has no uplink, no self-signup, and only the publisher may publish", () => {
  const config = verdaccioConfig({ readers: ["org-a", "org-b"] });
  assert.match(config, /^uplinks: \{\}$/m);
  assert.match(config, /max_users: -1/);
  assert.match(config, /access: publisher org-a org-b/);
  assert.match(config, /^ {4}publish: publisher$/m);
  assert.match(config, /enable: false/);
  assert.match(htpasswd({ a: "pw" }), /^a:\{SHA\}[A-Za-z0-9+/=]+\n$/);
  assert.match(VERDACCIO_IMAGE, /@sha256:[0-9a-f]{64}$/);
});

test("the registry log parser reads request lines and skips everything else", () => {
  const log = [
    '{"level":30,"time":1792457668146,"req":{"method":"GET","url":"/@future-agi%2fomega"}}',
    '{"level":25,"time":1792457668211,"request":{"method":"GET","url":"/@omega%2fcore"},"status":401}',
    "warn --- not json",
    '{"level":30,"msg":"no request"}'
  ].join("\n");
  assert.deepEqual(parseRequests(log).map((entry) => `${entry.method} ${entry.url}`), ["GET /@future-agi/omega", "GET /@omega/core"]);
});

/** A loopback registry stand-in that accepts a publish, serves it back, and logs every request. */
function loopbackRegistry() {
  const requests = [];
  const packuments = new Map();
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const url = decodeURIComponent(request.url);
      requests.push(`${request.method} ${url}`);
      const reply = (status, value) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.method === "PUT") {
        packuments.set(url, JSON.parse(body));
        return reply(201, {});
      }
      const stored = packuments.get(url);
      if (request.method === "GET" && stored) {
        const { _attachments, ...packument } = stored;
        return reply(200, packument);
      }
      return reply(404, { error: "not found" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}/` })));
}

test("npm is pinned to the approved registry for the scope as well as by --registry", () => {
  assert.deepEqual(registryArgs(dist, "http://127.0.0.1:4873/"), ["--registry", "http://127.0.0.1:4873/", `--${npmScope(dist)}:registry=http://127.0.0.1:4873/`]);
});

for (const publicStaging of [false, true]) test(`a project .npmrc cannot redirect publish-local (public staging: ${publicStaging})`, async () => {
  const approved = await loopbackRegistry();
  const other = await loopbackRegistry();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-publish-redirect-"));
  const started = process.cwd();
  try {
    const name = `${npmScope(dist)}/omega-guard-probe`;
    const pkg = path.join(dir, "pkg");
    await mkdir(pkg);
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name, version: "0.0.1", description: "publish guard probe", ...(publicStaging ? { publishConfig: { registry: PUBLIC_NPM_REGISTRY } } : {}) }));
    const release = path.join(dir, "release");
    await mkdir(release);
    const packEnv = await isolatedNpmEnv(path.join(dir, "pack-home"));
    const [packed] = JSON.parse((await runChecked(npmCommand(), ["pack", "--json", "--pack-destination", release], { cwd: pkg, env: packEnv })).stdout);
    const sha512 = createHash("sha512").update(await readFile(path.join(release, packed.filename))).digest("hex");
    const manifest = { names: dist.names, packages: [{ published: name, version: "0.0.1", tarball: packed.filename, sha512, integrity: packed.integrity, dependencies: {} }] };
    await writeFile(path.join(release, "MANIFEST.json"), JSON.stringify(manifest));
    // The reviewer's case: the directory publish-local runs from points the scope (and everything) elsewhere.
    const hostile = path.join(dir, "hostile");
    await mkdir(hostile);
    await writeFile(path.join(hostile, ".npmrc"), `${npmScope(dist)}:registry=${other.url}\nregistry=${other.url}\n`);
    process.chdir(hostile);
    const result = await publishRelease({ dir: release, registry: approved.url, env: { OMEGA_PUBLISH_AUTH: "u:p" } });
    assert.deepEqual(result.published, [{ name, version: "0.0.1", integrity: packed.integrity }]);
    assert.deepEqual(other.requests, [], "nothing reached the registry the project .npmrc named");
    assert.ok(approved.requests.includes(`PUT /${name}`), approved.requests.join("\n"));
  } finally {
    process.chdir(started);
    approved.server.close();
    other.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
