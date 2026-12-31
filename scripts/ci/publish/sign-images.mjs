#!/usr/bin/env node
// Sign the release images publish.yml has just pushed, then verify each signature the way the docs tell
// a user to (docs/public-docs/deploy/docker-image.md, "Verify an image").
//
//   node scripts/ci/publish/sign-images.mjs --registry ghcr.io/<owner> --version <x.y.z> --metadata <dir>
//
// Keyless cosign: the job's OIDC token gets a short-lived certificate that names this workflow and its ref,
// and the signature is recorded in the public Rekor log. No key or secret exists. <dir> holds the
// `docker buildx build --metadata-file` of each image (<image>.json); its index digest is what is signed, so a
// tag moved meanwhile cannot change it. Nothing is signed unless all five digests can be read.
// Every image is tried even when one fails. Exit 0 all signed and verified; 1 refused or failed; 2 usage.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PUBLISHED_IMAGES } from "../../release/registry-leftovers.mjs";
import { parseFlags } from "./lib.mjs";

export const ISSUER = "https://token.actions.githubusercontent.com";
export const IDENTITY =
  "^https://github\\.com/future-agi/omega/\\.github/workflows/publish\\.yml@refs/(heads/main|tags/v.+)$";

/** `<registry>/<name>@sha256:<digest>` from an image's build metadata; throws unless it is that image's push. Pure. */
export function signedReference(metadata, { registry, name, version }) {
  const digest = metadata?.["containerimage.digest"];
  if (!/^sha256:[0-9a-f]{64}$/.test(String(digest))) {
    throw new Error(`${name}: the build metadata names no image digest (${digest})`);
  }
  const pushed = String(metadata["image.name"] ?? "").split(",");
  if (!pushed.includes(`${registry}/${name}:${version}`)) {
    throw new Error(
      `${name}: the build metadata is of ${pushed.join(", ") || "no image"}, not ${version}`,
    );
  }
  return `${registry}/${name}@${digest}`;
}

function cosign(args) {
  const result = spawnSync("cosign", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status === 0) return null;
  return (result.error?.message ?? result.stderr ?? "").trim() || `exit ${result.status}`;
}

/** Runs cosign up to three times: the log, the certificate authority and the registry are other people's servers. */
async function attempt(args, waits, run) {
  let problem = run(args);
  for (const wait of waits) {
    if (problem === null) break;
    console.error(`cosign ${args[0]} failed, again in ${wait / 1000} s: ${problem}`);
    await sleep(wait);
    problem = run(args);
  }
  return problem;
}

export async function signImages(
  { registry, version, metadata },
  { images = PUBLISHED_IMAGES, waits = [10_000, 30_000], run = cosign } = {},
) {
  const references = images.map((name) => {
    const file = join(metadata, `${name}.json`);
    const reference = signedReference(JSON.parse(readFileSync(file, "utf8")), {
      registry,
      name,
      version,
    });
    return { name, reference };
  });
  const verify = [
    "verify",
    "--certificate-oidc-issuer",
    ISSUER,
    "--certificate-identity-regexp",
    IDENTITY,
  ];
  const rows = [];
  for (const { name, reference } of references) {
    let problem = await attempt(["sign", "--yes", reference], waits, run);
    if (problem !== null) problem = `not signed: ${problem}`;
    else {
      problem = await attempt([...verify, reference], waits, run);
      if (problem !== null) problem = `not verified: ${problem}`;
    }
    rows.push({ name, reference, problem });
  }
  return rows;
}

/** The job summary: each image, its version, its digest and the result. Pure. */
export function summary(rows, version) {
  return [
    "### Signed images",
    "",
    "| Image | Version | Digest | Signature |",
    "| --- | --- | --- | --- |",
    ...rows.map(({ name, reference, problem }) => {
      const result =
        problem === null
          ? "verified"
          : problem.startsWith("not signed")
            ? "**not signed**"
            : "**not verified**";
      return `| ${name} | ${version} | \`${reference.split("@")[1]}\` | ${result} |`;
    }),
    "",
  ].join("\n");
}

async function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), ["registry", "version", "metadata"]);
  } catch (error) {
    console.error(`sign-images: ${error.message}`);
    return 2;
  }
  try {
    const rows = await signImages(flags);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(rows, flags.version));
    for (const { reference, problem } of rows) {
      if (problem === null) console.log(`signed and verified ${reference}`);
      else console.error(`::error::${reference} ${problem.replaceAll("\n", " ")}`);
    }
    return rows.every(({ problem }) => problem === null) ? 0 : 1;
  } catch (error) {
    console.error(`::error::sign-images refused, nothing signed: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
