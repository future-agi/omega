#!/usr/bin/env node
/**
 * End to end against a real Hub registry (the Future AGI `omega_hub` app and its checker), with the
 * built CLI (`pnpm build` first). It publishes a copy of hub/first-agent, proves the version cannot be
 * shown or added while it waits for review, has a maintainer approve it, then adds it (the lock holds
 * the approved digest and bundle hash) and runs it keyless from the verified cache, and finally shows
 * that an edited cache file is refused.
 *
 *   OMEGA_HUB_E2E_REGISTRY=http://127.0.0.1:<port>/omega-hub/v1 \
 *   OMEGA_HUB_E2E_TOKEN_FILE=<a Hub token for the future-agi publisher> \
 *   OMEGA_HUB_E2E_APPROVE_CMD='<a maintainer approves every submission in review>' \
 *   [OMEGA_HUB_E2E_VERSION=1.0.0] node scripts/hub/registry-e2e.mjs
 *
 * Without the first two variables it says so and exits 0. Loopback registries only. The approval is a
 * maintainer's action, outside the CLI by design; for the registry's lane dev stack it is its
 * `omega_hub_dev_approve` command, which records the approval as a dev seed.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packEntry } from "../../packages/hub/src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(ROOT, "packages", "cli", "dist", "index.js");
const registry = process.env.OMEGA_HUB_E2E_REGISTRY;
const tokenFile = process.env.OMEGA_HUB_E2E_TOKEN_FILE;
const approveCmd = process.env.OMEGA_HUB_E2E_APPROVE_CMD;
const version = process.env.OMEGA_HUB_E2E_VERSION ?? "1.0.0";
if (!registry || !tokenFile) {
  console.log("registry-e2e: skipped (set OMEGA_HUB_E2E_REGISTRY and OMEGA_HUB_E2E_TOKEN_FILE to run it against a registry)");
  process.exit(0);
}
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(registry)) throw new Error("registry-e2e runs against a loopback registry only");
if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run pnpm build first`);

const DISCLOSURE = {
  summary: "A weather agent with one tool: it answers on a scripted model with no key, or on the model vendor you choose with --live.",
  network: "None in a keyless run. A live run calls only the model vendor you choose: OpenAI, Anthropic or Vertex AI.",
  files: "Reads nothing outside its folder and writes no files.",
  shell: "The agent runs no commands. Its test starts main.mjs once as a Node child process.",
  background: "None. It exits when it has printed its answer.",
  credentials: "A live run reads the one model key named under Keys needed. It stores nothing."
};

const work = mkdtempSync(path.join(os.tmpdir(), "omega-hub-registry-e2e-"));
const home = path.join(work, "home");
const project = path.join(work, "project");
const entryDir = path.join(work, "src", "hub", "first-agent");
for (const dir of [home, project]) mkdirSync(dir, { recursive: true });
cpSync(path.join(ROOT, "hub", "first-agent"), entryDir, { recursive: true });
const manifestPath = path.join(entryDir, "omega.hub.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
delete manifest.$schema;
writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version, disclosure: DISCLOSURE }, null, 2)}\n`);

const env = {
  PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"),
  GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), TMPDIR: os.tmpdir(), NODE_NO_WARNINGS: "1",
  // Every command names the loopback registry, so none can fall back to the production default.
  OMEGA_HUB_REGISTRY: registry
};
const ref = `hub:future-agi/first-agent@${version}`;
const results = [];
let failed = false;

function omega(args, input) {
  const run = spawnSync(process.execPath, [CLI, "hub", ...args], { cwd: project, env, input, encoding: "utf8", timeout: 20 * 60 * 1000 });
  return { code: run.status ?? 1, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

function step(name, ok, detail) {
  results.push({ step: name, ok, ...(detail ? { detail } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed = true;
}

let submission;

async function scenario() {
  const token = readFileSync(tokenFile, "utf8").trim();
  const login = omega(["login", "--registry", registry, "--token-stdin"], `${token}\n`);
  step("login stores the token without printing it", login.code === 0 && !login.out.includes(token), login.out.trim().split("\n")[0]);

  const published = omega(["publish", entryDir, "--wait", "--notes", "registry-e2e upload"]);
  submission = /submission ([0-9a-f-]{36})/.exec(published.out)?.[1];
  step("publish runs the local checks, uploads, and the registry's checks reach in_review", published.code === 0 && /Status: in_review\./.test(published.out) && !published.out.includes(token), submission ?? published.out.slice(-600));

  const shownEarly = omega(["show", ref]);
  step("show refuses the version while it waits for review", shownEarly.code === 3 && shownEarly.out.includes("not an approved version"), shownEarly.out.trim());
  const addedEarly = omega(["add", ref]);
  step("add refuses the version while it waits for review, and copies nothing", addedEarly.code === 3 && !existsSync(path.join(project, "first-agent")), addedEarly.out.trim());

  if (!approveCmd) step("a maintainer approves", false, "OMEGA_HUB_E2E_APPROVE_CMD is not set");
  else {
    const approved = spawnSync("sh", ["-c", approveCmd], { encoding: "utf8", timeout: 5 * 60 * 1000 });
    step("a maintainer approves", approved.status === 0, `${approved.stdout ?? ""}${approved.stderr ?? ""}`.trim().split("\n").slice(-1)[0]);
  }

  const status = omega(["status", submission ?? "missing"]);
  step("status shows the approval and the confirmed disclosure", status.code === 0 && status.out.includes(`Published as future-agi/first-agent@${version}`) && status.out.includes("Disclosure, confirmed in review:"), status.out.split("\n").slice(0, 2).join(" | "));

  const meta = await (await fetch(`${registry}/entries/future-agi/first-agent/versions/${version}`)).json();
  const packed = packEntry(entryDir);
  step("the registry's bundle is the CLI's canonical pack, byte for byte", meta.bundleSha256 === packed.bundleSha256 && meta.digest === packed.digest, `${meta.bundleSha256?.slice(0, 12)} ${meta.digest?.slice(0, 19)}`);

  const added = omega(["add", ref]);
  const lockPath = path.join(project, ".omega", "hub.lock.json");
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")).entries["first-agent"] : null;
  step("add verifies and records the approved digest and bundle hash in the lock", added.code === 0 && lock?.digest === meta.digest && lock?.bundleSha256 === meta.bundleSha256 && lock?.source === ref && lock?.tier === "official", JSON.stringify(lock));

  const ran = omega(["run", `hub:future-agi/first-agent@${version}`]);
  step("run hub: runs the verified copy keyless", ran.code === 0 && ran.out.includes("answer: In Lisbon today: sunny, 24 degrees."), ran.out.trim().split("\n").slice(-2).join(" | "));

  const cached = path.join(env.XDG_CACHE_HOME, "omega", "hub", String(meta.digest).replace("sha256:", ""), "hub", "first-agent", "main.mjs");
  if (!existsSync(cached)) {
    step("run hub: refuses a cached copy that changed", false, "no verified copy in the cache to edit");
    return;
  }
  chmodSync(cached, 0o644);
  appendFileSync(cached, "\n// edited after verification\n");
  const tampered = omega(["run", `hub:future-agi/first-agent@${version}`]);
  step("run hub: refuses a cached copy that changed", tampered.code === 1 && tampered.out.includes("changed since it was verified"), tampered.out.trim());
}

const restore = (dir) => {
  spawnSync("chmod", ["-R", "u+w", dir]);
  rmSync(dir, { recursive: true, force: true });
};
try {
  await scenario();
} catch (error) {
  step("the scenario ran to the end", false, error instanceof Error ? error.message : String(error));
} finally {
  // The temp HOME holds the stored Hub token: it goes whatever happened.
  restore(work);
}
console.log(JSON.stringify({ schema: "omega-hub-registry-e2e/v1", registry, version, submission, ok: !failed, results }, null, 2));
process.exit(failed ? 1 : 0);
