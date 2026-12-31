// Signing the release images: the real script with a stand-in cosign on PATH that records its calls, and the
// place of the step in publish.yml. Nothing here signs or reaches a registry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PUBLISHED_IMAGES } from "../../release/registry-leftovers.mjs";
import { jobsOf, parseWorkflow } from "../workflow-policy/load.mjs";
import { loadPublishPolicy, REPO_ROOT } from "./lib.mjs";
import { IDENTITY, ISSUER, signImages, signedReference } from "./sign-images.mjs";

const REGISTRY = "ghcr.io/future-agi";
const digestOf = (name) => `sha256:${String(PUBLISHED_IMAGES.indexOf(name) + 1).repeat(64)}`;
const metadataOf = (name) => ({
  "containerimage.digest": digestOf(name),
  "image.name": `${REGISTRY}/${name}:1.2.3,${REGISTRY}/${name}:latest`,
});

function fixture(t, change = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sign-images-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of PUBLISHED_IMAGES) {
    const metadata = name in change ? change[name] : metadataOf(name);
    if (metadata !== null) writeFileSync(join(dir, `${name}.json`), JSON.stringify(metadata));
  }
  return dir;
}

test("the script signs and then verifies all five images by digest, and lists them in the job summary", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "cosign"), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$COSIGN_CALLS"\n');
  chmodSync(join(dir, "cosign"), 0o755);
  const env = {
    PATH: `${dir}:${process.env.PATH}`,
    COSIGN_CALLS: join(dir, "calls"),
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
  };
  const script = join(REPO_ROOT, "scripts/ci/publish/sign-images.mjs");
  const args = [script, "--registry", REGISTRY, "--version", "1.2.3", "--metadata", dir];
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    readFileSync(env.COSIGN_CALLS, "utf8").trim().split("\n"),
    PUBLISHED_IMAGES.flatMap((name) => [
      `sign --yes ${REGISTRY}/${name}@${digestOf(name)}`,
      `verify --certificate-oidc-issuer ${ISSUER} --certificate-identity-regexp ${IDENTITY} ${REGISTRY}/${name}@${digestOf(name)}`,
    ]),
  );
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  for (const name of PUBLISHED_IMAGES)
    assert.ok(summary.includes(`| ${name} | 1.2.3 | \`${digestOf(name)}\` | verified |`), summary);

  writeFileSync(join(dir, "cosign"), "#!/bin/sh\nexit 0\n");
  assert.equal(
    spawnSync(process.execPath, args.slice(0, -2), { env }).status,
    2,
    "a missing flag is a usage error",
  );
});

test("nothing is signed when one image has no digest, or its metadata is of another push", async (t) => {
  const bad = [
    [null, /ENOENT/],
    [
      { ...metadataOf("omega-studio"), "containerimage.digest": undefined },
      /names no image digest/,
    ],
    [
      { ...metadataOf("omega-studio"), "containerimage.digest": "sha256:abc" },
      /names no image digest/,
    ],
    [
      { ...metadataOf("omega-studio"), "image.name": `${REGISTRY}/omega-studio:1.2.2` },
      /not 1\.2\.3/,
    ],
    [metadataOf("omega-cli"), /omega-studio: the build metadata is of .*omega-cli/],
  ];
  for (const [metadata, reason] of bad) {
    const calls = [];
    const options = {
      registry: REGISTRY,
      version: "1.2.3",
      metadata: fixture(t, { "omega-studio": metadata }),
    };
    await assert.rejects(signImages(options, { run: (args) => calls.push(args) && null }), reason);
    assert.deepEqual(calls, []);
  }
  assert.throws(
    () => signedReference(null, { registry: REGISTRY, name: "omega-cli", version: "1.2.3" }),
    /no image digest/,
  );
});

test("a call that fails is tried again; one that keeps failing fails its image and the others are still signed", async (t) => {
  const options = { registry: REGISTRY, version: "1.2.3", metadata: fixture(t) };
  const problems = async (failing) => {
    const rows = await signImages(options, { waits: [0, 0], run: failing });
    return Object.fromEntries(
      rows.filter((row) => row.problem).map((row) => [row.name, row.problem]),
    );
  };
  let first = true;
  const once = () => (first ? ((first = false), "timeout") : null);
  assert.deepEqual(await problems(once), {});

  let calls = 0;
  const noSignature = (args) =>
    args[0] === "sign" && args.at(-1).includes("/omega-server@") ? (calls++, "denied") : null;
  assert.deepEqual(await problems(noSignature), { "omega-server": "not signed: denied" });
  assert.equal(calls, 3);
  const wrongSigner = (args) =>
    args[0] === "verify" && args.at(-1).includes("/omega-cli@") ? "no matching signatures" : null;
  assert.deepEqual(await problems(wrongSigner), {
    "omega-cli": "not verified: no matching signatures",
  });
});

test("the accepted signer is publish.yml of the canonical repository, on main or a release tag", () => {
  const { repository, workflow } = loadPublishPolicy().publish;
  const signer = `https://github.com/${repository}/.github/workflows/${workflow}@`;
  const accepted = new RegExp(IDENTITY);
  assert.match(`${signer}refs/heads/main`, accepted);
  assert.match(`${signer}refs/tags/v1.2.3`, accepted);
  for (const other of [
    `${signer}refs/heads/feature`,
    `${signer}refs/pull/1/merge`,
    `${signer}refs/heads/main2`,
    `https://github.com/${repository}/.github/workflows/docker-publish.yml@refs/tags/v1.2.3`,
    `https://github.com/${repository}-fork/.github/workflows/${workflow}@refs/heads/main`,
    `https://github.com/someone/omega/.github/workflows/${workflow}@refs/heads/main`,
  ]) {
    assert.doesNotMatch(other, accepted);
  }
  const page = readFileSync(join(REPO_ROOT, "docs/public-docs/deploy/docker-image.md"), "utf8");
  assert.ok(
    page.includes(`--certificate-oidc-issuer ${ISSUER} \\`),
    "the docs name the same issuer",
  );
  assert.ok(page.includes(`--certificate-identity-regexp '${IDENTITY}' \\`), "and the same signer");
});

test("publish-ghcr installs cosign after the approval, and signs what it pushed after the push", () => {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const job = Object.fromEntries(jobsOf(parseWorkflow(text, "publish.yml").workflow.value))[
    "publish-ghcr"
  ];
  const at = (match) => job.steps.findIndex((step) => match(step.uses ?? step.run ?? ""));
  const approval = at((step) => step.includes("verify-approval.mjs"));
  const install = at((step) => step.startsWith("sigstore/cosign-installer@"));
  const push = at((step) => step.includes("--push"));
  const sign = at((step) => step.includes("sign-images.mjs"));
  assert.ok(
    approval >= 0 && approval < install && install < push && push < sign,
    `${[approval, install, push, sign]}`,
  );
  assert.equal(sign, job.steps.length - 1);
  assert.equal(job.steps[sign].if, undefined, "it runs only after a successful push");
  assert.equal(job.steps[sign]["continue-on-error"], undefined);
  assert.equal(job.permissions["id-token"], "write");

  const script = job.steps[push].run;
  const pushFunction = script.slice(script.indexOf("push() {"));
  assert.match(pushFunction, /--metadata-file "\$METADATA\/\$name\.json"/);
  assert.equal(job.steps[push].env.METADATA, job.steps[sign].env.METADATA);
  const pushed = [...script.matchAll(/^\s*push (omega-[a-z]+) /gm)].map((match) => match[1]);
  assert.deepEqual(pushed.sort(), [...PUBLISHED_IMAGES].sort());
  assert.ok(existsSync(join(REPO_ROOT, "scripts/ci/publish/sign-images.mjs")));
});
