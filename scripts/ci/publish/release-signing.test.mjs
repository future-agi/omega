// No GitHub Release of Omega ships unsigned: installed copies refuse one, so it would stop their updates. The steps of
// publish.yml that see to it, read from the workflow and run as the runner runs them, without a key, with another key and
// with an unsigned release. Nothing is published, and the real key is not needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { generateCliArchiveProvenance } from "../../release/cli-archive-provenance.mjs";
import { jobsOf, parseWorkflow } from "../workflow-policy/load.mjs";
import { REPO_ROOT } from "./lib.mjs";

const releaseSteps = () => {
  const text = readFileSync(path.join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const jobs = Object.fromEntries(jobsOf(parseWorkflow(text, "publish.yml").workflow.value));
  return jobs["publish-github-release"].steps;
};
const stepThat = (words) => {
  const found = releaseSteps().filter((step) => (step.run ?? "").includes(words));
  assert.equal(found.length, 1, words);
  return found[0];
};
/** Runs a step of the job as the runner does, with the step's own literal variables. */
const runStep = (step, env) =>
  spawnSync("bash", ["-e", "-c", step.run], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      VERSION: "1.5.0",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_REPOSITORY: "future-agi/omega",
      ...Object.fromEntries(
        Object.entries(step.env ?? {}).filter(([, value]) => !String(value).includes("${{")),
      ),
      ...env,
    },
  });

test("no step that guards the signature of a release can be skipped or fail unseen, and the key is checked first", () => {
  const steps = releaseSteps();
  const at = (words) => steps.findIndex(({ name }) => name === stepThat(words).name);
  const order = [
    at("cli-archive-provenance.mjs check-key"),
    at("pnpm install --frozen-lockfile"),
    at("cli-archive-provenance.mjs generate"),
    at("cli-archive-provenance.mjs verify"),
    at("gh release create"),
  ];
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  for (const index of order) {
    assert.equal(steps[index].if, undefined, steps[index].name);
    assert.equal(steps[index]["continue-on-error"], undefined, steps[index].name);
  }
});

test("the key check of publish.yml refuses a missing, damaged, other or unpinned key and prints none of it", () => {
  const step = stepThat("cli-archive-provenance.mjs check-key");
  const pem = (type, options) =>
    generateKeyPairSync(type, options).privateKey.export({ type: "pkcs8", format: "pem" });
  const other = pem("ed25519");
  const cases = [
    [{}, /RELEASE_SIGNING_PRIVATE_KEY is missing/u],
    [{ RELEASE_SIGNING_PRIVATE_KEY: "  \n" }, /RELEASE_SIGNING_PRIVATE_KEY is missing/u],
    [{ RELEASE_SIGNING_PRIVATE_KEY: "damaged-key-text" }, /is not a private key in PEM form/u],
    [
      { RELEASE_SIGNING_PRIVATE_KEY: pem("ec", { namedCurve: "P-256" }) },
      /must be an Ed25519 key/u,
    ],
    [{ RELEASE_SIGNING_PRIVATE_KEY: other }, /release-signing-key\.json pins 50eb095b/u],
  ];
  for (const [env, reason] of cases) {
    const ran = runStep(step, env);
    assert.equal(ran.status, 1, ran.stdout + ran.stderr);
    assert.match(ran.stderr, reason);
    for (const line of (env.RELEASE_SIGNING_PRIVATE_KEY ?? "").split("\n"))
      if (line.trim() !== "" && !line.startsWith("-----"))
        assert.ok(!(ran.stdout + ran.stderr).includes(line), "a part of the key was printed");
  }
});

test("the signing step of publish.yml ends without a key, and its verification refuses an unsigned release or another key", (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "omega-release-signing-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const assets = path.join(temp, "gh-release-assets");
  mkdirSync(assets);
  const [archive, ...others] = [
    "omega-cli-1.5.0.tar.gz",
    "omega-vscode-1.5.0.vsix",
    "omega.rb",
    "omega-1.5.0.all.bottle.tar.gz",
  ].map((name) => path.join(assets, name));
  for (const file of [archive, ...others]) writeFileSync(file, `bytes of ${path.basename(file)}\n`);
  const keyPath = path.join(temp, "key.pem");
  writeFileSync(
    keyPath,
    generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
  );
  const unsigned = runStep(stepThat("cli-archive-provenance.mjs generate"), {
    RUNNER_TEMP: temp,
  });
  assert.notEqual(unsigned.status, 0, unsigned.stdout);
  assert.match(unsigned.stderr, /No signing private key configured/u);

  const generate = (more) =>
    generateCliArchiveProvenance({
      archivePath: archive,
      outDir: assets,
      tag: "v1.5.0",
      version: "1.5.0",
      commit: "a".repeat(40),
      ...more,
    });
  const verify = () =>
    runStep(stepThat("cli-archive-provenance.mjs verify"), { RUNNER_TEMP: temp });
  generate({ allowUnsigned: true, env: {} });
  assert.notEqual(verify().status, 0, "an unsigned release");
  generate({ signingKeyPath: keyPath, env: {} });
  const other = verify();
  assert.notEqual(other.status, 0, "a release signed with another key");
  assert.match(other.stderr, /mismatch against out-of-band trust anchor/u);
});

test("omega update ships with the key that publish.yml requires", () => {
  const client = readFileSync(
    path.join(REPO_ROOT, "packages/cli/src/update/release-signature.ts"),
    "utf8",
  );
  assert.ok(
    client.includes(
      readFileSync(path.join(REPO_ROOT, "scripts/release/release-signing-public.pem"), "utf8"),
    ),
  );
});
