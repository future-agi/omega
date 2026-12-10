// scripts/release/runtime-image.mjs: what the runtime image's release dry run stages and runs. Its staging refuses
// what one context for two architectures cannot carry, its dry run writes an OCI archive and pushes nowhere, and its
// signing proof stays on this host (a loopback registry and a throwaway key).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  RELEASE_BASE_IMAGE, RELEASE_BASE_TAG, RELEASE_BASE_DIGEST, assertNothingLeavesHost, assertPushedDigest, BINFMT_IMAGE, BUILDER, cleanupCommands, signingEnv, dryRunCommands, localRegistryCommands, nativeAddons, REGISTRY_IMAGE, refuseStaging, RUNTIME_REPOSITORY, runtimeSbom
} from "./runtime-image.mjs";

const CONTEXT = "/tmp/out/ctx";
const OUT = "/tmp/out";
// Synthetic digests: hex patterns, not the digest of any image.
const DIGEST = `sha256:${"ab".repeat(32)}`;
const OTHER_DIGEST = `sha256:${"cd".repeat(32)}`;

function tree(files) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-runtime-image-test-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

test("runtime-image.mjs refuses a package source and a staged *.node file", () => {
  const clean = tree({ "omega/dist/index.js": "", "omega/node_modules/a/package.json": "{}" });
  const native = tree({ "omega/dist/index.js": "", "omega/node_modules/.pnpm/b@1/node_modules/b/build/Release/b.node": "\x7fELF" });
  try {
    assert.deepEqual(nativeAddons(clean), []);
    assert.doesNotThrow(() => refuseStaging({ source: { kind: "checkout", root: "/src" }, dir: clean }));
    assert.throws(() => refuseStaging({ source: { kind: "package", root: "/opt/omega", name: "omega", version: "1.0.0", bin: "dist/index.js" }, dir: clean }),
      /from an Omega checkout/);
    assert.deepEqual(nativeAddons(native), ["omega/node_modules/.pnpm/b@1/node_modules/b/build/Release/b.node"]);
    assert.throws(() => refuseStaging({ source: { kind: "checkout", root: "/src" }, dir: native }), /b\.node/);
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(native, { recursive: true, force: true });
  }
});

test("the dry run builds amd64 and arm64 into an OCI archive and pushes nowhere", () => {
  const commands = dryRunCommands({ context: CONTEXT, out: OUT, version: "1.4.0" });
  const flat = commands.map((argv) => argv.join(" "));
  assert.ok(flat.every((line) => line.startsWith("docker ")), flat.join("\n"));
  const multi = flat.find((line) => line.includes("--platform linux/amd64,linux/arm64"));
  assert.ok(multi, "a multi-platform build");
  assert.match(multi, /--output type=oci,dest=\/tmp\/out\/runtime\.oci\.tar/);
  assert.match(multi, new RegExp(`--tag ${RUNTIME_REPOSITORY.replaceAll(".", "\\.")}:1\\.4\\.0`));
  assert.match(multi, /--provenance=false/);
  assert.ok(multi.endsWith(` ${CONTEXT}`));
  for (const line of flat) {
    assert.doesNotMatch(line, /--push\b|type=registry|push=true|\blogin\b/, line);
  }
  assert.ok(flat.some((line) => line.includes("--load") && line.includes("--platform linux/amd64")), "a local single-platform load to read the labels");
  assert.ok(flat.includes(`docker run --privileged --rm ${BINFMT_IMAGE} --install arm64`));
  assert.match(BINFMT_IMAGE, /@sha256:[0-9a-f]{64}$/);
  assert.doesNotThrow(() => assertNothingLeavesHost(commands));
});

test("assertNothingLeavesHost refuses a push to any registry but this host's loopback", () => {
  for (const argv of [
    ["docker", "buildx", "build", "--push", "--tag", "ghcr.io/future-agi/omega-serve-runtime:1", "."],
    ["docker", "buildx", "build", "--output", "type=registry", "--tag", "ghcr.io/future-agi/omega-serve-runtime:1", "."],
    ["docker", "buildx", "build", "--output", "type=image,name=ghcr.io/x/y:1,push=true", "."],
    ["docker", "push", "ghcr.io/future-agi/omega-serve-runtime:1"],
    ["docker", "image", "push", "ghcr.io/future-agi/omega-serve-runtime:1"],
    ["docker", "buildx", "build", "--output=type=registry", "--tag=ghcr.io/future-agi/omega-serve-runtime:1", "."],
    ["docker", "buildx", "build", "-o", "type=image,name=ghcr.io/x/y:1,push=1", "."],
    ["docker", "buildx", "build", "-o", "type=image,name=ghcr.io/x/y:1,push=TRUE", "."],
    ["docker", "login", "ghcr.io"],
    ["cosign", "sign", "--key", "k", "ghcr.io/future-agi/omega-serve-runtime@sha256:" + "a".repeat(64)]
  ]) {
    assert.throws(() => assertNothingLeavesHost([argv]), /leave this host|log in/, argv.join(" "));
  }
  assert.doesNotThrow(() => assertNothingLeavesHost(localRegistryCommands({ context: CONTEXT, out: OUT, version: "1", port: 5999, keyDir: "/tmp/out/key", indexDigest: DIGEST })));
});

test("assertNothingLeavesHost is an allowlist: the four shapes a denylist missed are refused", () => {
  for (const argv of [
    // a quoted name list and an upper-case key
    ["docker", "buildx", "build", "--output", "type=image,\"name=ghcr.io/x/y:1,127.0.0.1:5999/y:1\",push=true", "."],
    ["docker", "buildx", "build", "--output", "TYPE=image,NAME=ghcr.io/x/y:1,PUSH=true", "."],
    ["docker", "buildx", "imagetools", "create", "--tag", "ghcr.io/future-agi/omega-serve-runtime:1", "127.0.0.1:5999/omega-serve-runtime:1"],
    ["docker", "manifest", "push", "ghcr.io/future-agi/omega-serve-runtime:1"],
    // the module's own shapes with something added or changed
    ["docker", "buildx", "build", "--builder", BUILDER, "--platform", "linux/amd64", "--provenance=false", "--load", "--tag", "omega-serve-runtime:dryrun", "--push", "."],
    ["docker", "buildx", "rm", "other-builder"],
    ["docker", "run", "--rm", "alpine", "true"],
    ["skopeo", "copy", "oci-archive:/tmp/out/runtime.oci.tar", "docker://ghcr.io/x/y:1"],
    ["cosign", "sign", "--key", "k", "127.0.0.1:5999/other@" + DIGEST]
  ]) {
    assert.throws(() => assertNothingLeavesHost([argv]), /leave this host|own commands/, argv.join(" "));
  }
});

test("the signing proof signs, attests and verifies the archived index digest, never a tag", () => {
  const commands = localRegistryCommands({ context: CONTEXT, out: OUT, version: "1.4.0", port: 5999, keyDir: "/tmp/out/key", indexDigest: DIGEST });
  const ref = `127.0.0.1:5999/omega-serve-runtime@${DIGEST}`;
  for (const verb of ["sign", "attest", "verify", "verify-attestation"]) {
    const command = commands.find((argv) => argv[0] === "cosign" && argv[1] === verb);
    assert.ok(command, `a cosign ${verb} command`);
    assert.equal(command.at(-1), ref, `cosign ${verb} targets ref@digest`);
  }
  const push = commands.find((argv) => argv[1] === "buildx" && argv[2] === "build");
  assert.ok(push.includes("--metadata-file"), "the push records the digest it pushed");
  assert.ok(push.some((arg) => arg.includes("omega-serve-runtime:1.4.0")), "the push is by tag; only the signing is by digest");
  assert.throws(() => localRegistryCommands({ context: CONTEXT, out: OUT, version: "1.4.0", port: 5999, keyDir: "/k", indexDigest: "latest" }), /digest/);
  assert.throws(() => localRegistryCommands({ context: CONTEXT, out: OUT, version: "1.4.0", port: 5999, keyDir: "/k" }), /digest/);
});

test("a pushed index digest that differs from the archived one is refused", () => {
  assert.equal(assertPushedDigest(JSON.stringify({ "containerimage.digest": DIGEST }), DIGEST), DIGEST);
  assert.throws(() => assertPushedDigest(JSON.stringify({ "containerimage.digest": OTHER_DIGEST }), DIGEST), /differs from the archived/);
  assert.throws(() => assertPushedDigest("{}", DIGEST), /no containerimage\.digest/);
  assert.throws(() => assertPushedDigest("not json", DIGEST), /no containerimage\.digest/);
});

test("the dry run's last step removes its buildx builder, and the guard allows it", () => {
  const cleanup = cleanupCommands();
  assert.deepEqual(cleanup, [["docker", "buildx", "rm", BUILDER]]);
  assert.doesNotThrow(() => assertNothingLeavesHost(cleanup));
});

test("the signing proof uses a loopback registry:2 and a throwaway key, and nothing else", () => {
  const commands = localRegistryCommands({ context: CONTEXT, out: OUT, version: "1.4.0", port: 5999, keyDir: "/tmp/out/key", indexDigest: DIGEST });
  const flat = commands.map((argv) => argv.join(" "));
  assert.match(REGISTRY_IMAGE, /^registry:2[.0-9]*@sha256:[0-9a-f]{64}$/);
  assert.ok(flat.some((line) => line.includes("--publish 127.0.0.1:5999:5000") && line.includes(REGISTRY_IMAGE)), flat.join("\n"));
  assert.ok(flat.some((line) => line.startsWith("cosign generate-key-pair")));
  assert.ok(flat.some((line) => line.startsWith("cosign sign ") && line.includes("--key /tmp/out/key/cosign.key") && line.includes("--tlog-upload=false")));
  assert.ok(flat.some((line) => line.startsWith("cosign attest ") && line.includes("--type cyclonedx")));
  assert.ok(flat.some((line) => line.startsWith("cosign verify ")));
  assert.ok(flat.every((line) => !line.includes("ghcr.io") || !/push|cosign/.test(line)), "nothing pushes or signs at ghcr.io");
  assert.doesNotThrow(() => assertNothingLeavesHost(commands));
  assert.throws(() => localRegistryCommands({ context: CONTEXT, out: OUT, version: "1.4.0", port: 80_000, keyDir: "/k", indexDigest: DIGEST }), /port/);
});

test("the SBOM lists each staged package once, as CycloneDX for the image", () => {
  const dir = tree({
    "omega/package.json": JSON.stringify({ name: "@omega/cli", version: "1.4.0", license: "Apache-2.0" }),
    "omega/node_modules/.pnpm/zod@3.23.8/node_modules/zod/package.json": JSON.stringify({ name: "zod", version: "3.23.8", license: "MIT" }),
    "omega/node_modules/.pnpm/@scope+x@1.0.0/node_modules/@scope/x/package.json": JSON.stringify({ name: "@scope/x", version: "1.0.0" }),
    "omega/node_modules/zod/package.json": JSON.stringify({ name: "zod", version: "3.23.8", license: "MIT" }),
    "omega/node_modules/.pnpm/zod@3.23.8/node_modules/zod/lib/package.json": JSON.stringify({ type: "module" })
  });
  try {
    const sbom = runtimeSbom({ context: dir, version: "1.4.0", timestamp: "2026-11-18T00:00:00.000Z" });
    assert.equal(sbom.bomFormat, "CycloneDX");
    assert.equal(sbom.metadata.component.type, "container");
    assert.equal(sbom.metadata.component.name, RUNTIME_REPOSITORY);
    assert.equal(sbom.metadata.component.version, "1.4.0");
    assert.deepEqual(sbom.components.map((entry) => `${entry.group ? `${entry.group}/` : ""}${entry.name}@${entry.version}`), ["@omega/cli@1.4.0", "@scope/x@1.0.0", "zod@3.23.8"]);
    assert.equal(sbom.components.find((entry) => entry.name === "zod").purl, "pkg:npm/zod@3.23.8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cosign runs without any COSIGN_* setting of the caller, so no setting redirects a signature", () => {
  const env = signingEnv({ PATH: "/usr/bin", COSIGN_REPOSITORY: "ghcr.io/future-agi/omega-serve-runtime", cosign_experimental: "1", COSIGN_PASSWORD: "x" });
  assert.deepEqual(env, { PATH: "/usr/bin", COSIGN_PASSWORD: "" });
});

test("the release image starts FROM the default Node base pinned by its registry digest", () => {
  assert.match(RELEASE_BASE_DIGEST, /^sha256:[0-9a-f]{64}$/);
  assert.equal(RELEASE_BASE_IMAGE, `${RELEASE_BASE_TAG}@${RELEASE_BASE_DIGEST}`);
  // The tag stays the one @omega/agent-server builds local runtimes FROM (DEFAULT_BASE_IMAGE), so the two never drift apart.
  const dockerfileSource = readFileSync(new URL("../../packages/agent-server/src/deploy/dockerfile.ts", import.meta.url), "utf8");
  assert.equal(/export const DEFAULT_BASE_IMAGE = "([^"]+)";/.exec(dockerfileSource)?.[1], RELEASE_BASE_TAG);
  // The release context is staged FROM the pinned reference, never the bare tag.
  const script = readFileSync(new URL("./runtime-image.mjs", import.meta.url), "utf8");
  assert.match(script, /stageRuntimeContext\(\{\s*source, dir: context, baseImage: RELEASE_BASE_IMAGE,/);
  assert.doesNotMatch(script, /baseImage: server\.DEFAULT_BASE_IMAGE/);
});
