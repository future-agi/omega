#!/usr/bin/env node
// make-release-manifest.mjs — emit a `latest.json` for a built Omega bundle tarball.
//
// The owner "triggers an upgrade" by publishing a new tarball + a new latest.json to
// their release server. This script computes the tarball's sha256 and prints the
// manifest that `omega update` and scripts/install-remote.sh consume. See
// docs/maintainers/RELEASE-SERVER-CONTRACT.md for the full contract.
//
// Usage:
//   node scripts/make-release-manifest.mjs \
//     --tarball packages/cli/dist-bundle/omega-cli-0.2.0.tgz \
//     --version 0.2.0 \
//     [--base-url https://<release server>] [--channel stable] \
//     [--url https://cdn.example/omega-cli-0.2.0.tgz] \
//     [--notes "Fixes X, adds Y"] [--min-node 22] \
//     [--out packages/cli/dist-bundle/latest.json]
//
// If --url is omitted it is derived as {base-url}/{channel}/{tarball-basename}, which
// matches the default layout install-remote.sh downloads from. Prints to stdout unless
// --out is given.
//
// --base-url defaults to release/distribution.json `releaseServer.baseUrl` (https, on a zone Future
// AGI holds; scripts/release/coordinates.mjs validates it). With neither --base-url, --url nor that
// value, nothing is written: a manifest must never point clients at a host we do not hold.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadDistribution, releaseServerBaseUrl } from "./release/coordinates.mjs";

const DEFAULT_CHANNEL = "stable";
const VERSION_PATTERN = /^\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?$/;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      throw new Error(`unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for --${key}`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function fail(message) {
  process.stderr.write(`make-release-manifest: ${message}\n`);
  process.exit(1);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
    return;
  }

  const tarball = args.tarball;
  const version = args.version;
  if (!tarball) fail("--tarball is required");
  if (!version) fail("--version is required");
  if (!VERSION_PATTERN.test(version)) fail(`--version is not a valid version: ${version}`);

  let configured = "";
  try {
    configured = releaseServerBaseUrl(loadDistribution());
  } catch (error) {
    if (!args["base-url"] && !args.url) fail(error.message);
  }
  const baseUrl = (args["base-url"] ?? configured).replace(/\/+$/, "");
  const channel = args.channel ?? DEFAULT_CHANNEL;
  if (!/^[A-Za-z0-9._-]+$/.test(channel)) fail(`invalid --channel: ${channel}`);
  if (!args.url && baseUrl === "") {
    fail("no release server: pass --base-url (or --url), or set releaseServer.baseUrl in release/distribution.json (docs/maintainers/RELEASE-SERVER-CONTRACT.md)");
  }

  let bytes;
  try {
    bytes = readFileSync(tarball);
  } catch (error) {
    fail(`could not read tarball ${tarball}: ${error.message}`);
    return;
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const url = args.url ?? `${baseUrl}/${channel}/${path.basename(tarball)}`;
  if (!/^https?:\/\//.test(url)) fail(`--url must be http(s): ${url}`);

  const manifest = { version, url, sha256 };
  if (args.notes !== undefined) manifest.notes = args.notes;
  if (args["min-node"] !== undefined) {
    const minNode = Number.parseInt(args["min-node"], 10);
    if (!Number.isInteger(minNode) || minNode < 1) fail(`--min-node must be a positive integer: ${args["min-node"]}`);
    manifest.minNode = minNode;
  }

  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (args.out) {
    writeFileSync(args.out, json);
    process.stderr.write(`wrote ${args.out} (sha256 ${sha256})\n`);
  } else {
    process.stdout.write(json);
  }
}

main();
