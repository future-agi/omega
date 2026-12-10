#!/usr/bin/env node
// Run a command against a THROW-AWAY Pinecone serverless index, then delete the index and prove it is gone.
//
//   PINECONE_API_KEY=... node scripts/memory-live/pinecone-temp-index.mjs -- \
//     pnpm --filter @omega/memory exec vitest run src/backends/memory-pinecone.live.test.ts
//
// 1. Lists the project's indexes (the "before" list).
// 2. Creates `omega-live-<random>`: serverless, aws us-east-1 (the region a starter project may use), cosine,
//    OMEGA_PINECONE_TEMP_DIMENSION numbers wide (default 64), deletion protection off.
// 3. Waits until the index is ready, then runs the command with OMEGA_TEST_PINECONE_HOST (https://<host>) and
//    OMEGA_TEST_PINECONE_API_KEY set. The command's exit code becomes this script's, unless cleanup fails.
// 4. Always deletes the index, waits until the list no longer names it, and checks the list against "before":
//    when the project had no index before, the list must be empty again. Indexes that were there before are
//    never touched; the script names them, so a run on a shared project says what it left alone.
// It prints one JSON line, prefixed "pinecone-temp-index:", with the index name, dimension, timings, the
// command's exit code and the before/after index counts. It never prints the key or the host's project id.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const API = "https://api.pinecone.io";
const VERSION = "2025-01";
const key = process.env.PINECONE_API_KEY;
const dimension = Number(process.env.OMEGA_PINECONE_TEMP_DIMENSION ?? "64");
const separator = process.argv.indexOf("--");
const command = separator === -1 ? [] : process.argv.slice(separator + 1);

if (!key) {
  console.error("pinecone-temp-index: PINECONE_API_KEY is not set");
  process.exit(2);
}
if (command.length === 0) {
  console.error("pinecone-temp-index: give the command after --");
  process.exit(2);
}
if (!Number.isInteger(dimension) || dimension < 1) {
  console.error("pinecone-temp-index: OMEGA_PINECONE_TEMP_DIMENSION must be a positive integer");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { "Api-Key": key, "X-Pinecone-API-Version": VERSION, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  if (!response.ok && !(method === "DELETE" && response.status === 404)) {
    throw new Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  return text === "" ? {} : JSON.parse(text);
}

const names = async () => ((await api("GET", "/indexes")).indexes ?? []).map((index) => index.name);

function run(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.on("error", () => resolve(127));
  });
}

const name = `omega-live-${randomBytes(4).toString("hex")}`;
const before = await names();
const started = Date.now();
let created = false;
let commandExit = 1;
let readyMs;
let failure;
try {
  await api("POST", "/indexes", {
    name,
    dimension,
    metric: "cosine",
    spec: { serverless: { cloud: "aws", region: "us-east-1" } },
    deletion_protection: "disabled"
  });
  created = true;
  let host;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const described = await api("GET", `/indexes/${name}`);
    if (described.status?.ready === true && typeof described.host === "string") {
      host = described.host;
      break;
    }
    await sleep(2000);
  }
  if (host === undefined) throw new Error(`index ${name} was not ready within 240 s`);
  readyMs = Date.now() - started;
  commandExit = await run(command, { ...process.env, OMEGA_TEST_PINECONE_HOST: `https://${host}`, OMEGA_TEST_PINECONE_API_KEY: key });
} catch (error) {
  failure = String(error?.message ?? error);
} finally {
  let gone = !created;
  let after = before;
  if (created) {
    try {
      await api("DELETE", `/indexes/${name}`);
      for (let attempt = 0; attempt < 90 && !gone; attempt += 1) {
        after = await names();
        gone = !after.includes(name);
        if (!gone) await sleep(2000);
      }
    } catch (error) {
      failure = `${failure ? `${failure}; ` : ""}cleanup: ${String(error?.message ?? error)}`;
    }
  }
  const emptyAgain = before.length === 0 ? after.length === 0 : undefined;
  const summary = {
    index: name,
    dimension,
    region: "aws/us-east-1",
    readyMs,
    commandExit,
    deleted: gone,
    indexesBefore: before.length,
    indexesAfter: after.length,
    ...(emptyAgain !== undefined ? { listEmptyAfterDelete: emptyAgain } : { leftAlone: before }),
    ...(failure ? { failure } : {})
  };
  console.log(`pinecone-temp-index: ${JSON.stringify(summary)}`);
  if (!gone || emptyAgain === false) {
    console.error(`pinecone-temp-index: FAIL: ${gone ? "the index list is not empty again" : `${name} was not deleted; delete it by hand`}`);
    process.exit(1);
  }
  process.exit(failure ? 1 : commandExit);
}
