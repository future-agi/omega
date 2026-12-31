#!/usr/bin/env node
/**
 * P2 multi-host swarm proof.
 *
 * The live mode is deliberately an operator-driven harness: it creates only the VMs named by this run, starts the
 * already-built Omega binary under a small restart loop, and always deletes provisioned VMs in finally. The executor
 * is the worker's --fake-executor path, so the run has no provider calls or API spend.
 *
 * Usage on the proof VM:
 *   node bench/swarm-multihost/run-bench.mjs --live --hub-url https://hub:8443 \
 *     --hub-host swarm-p2-hub --operator-token-file /tmp/operator-token \
 *     --swarm-token-file /tmp/swarm-token --worker-hosts swarm-p2-w01,...,swarm-p2-w20 \
 *     --project YOUR_PROJECT --zone us-central1-a
 *
 * Pass --provision with --owner to create the names from --hub-host/--worker-hosts from --source-instance with the
 * required SPOT shapes, labelled owner=<owner>. Pass --provisioned when an external provisioning step created those names, so cleanup still deletes
 * them in finally. The hub's serve/TLS/Postgres bootstrap remains an explicit operator step on the source image.
 *
 * `--local` runs the same loop with every process on this computer (local-machine.mjs), for a build of this
 * repository. Its report says `machines: 1`: it is not the multi-host proof.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { localMachine } from "./local-machine.mjs";

const execFileAsync = promisify(execFile);

export const P2_GATES = Object.freeze({
  leaseP99Ms: 250,
  boardLagP99Ms: 2_000,
  hubRssFraction: 0.2,
  failoverMs: 40_000,
  subscriberEventsPerSecond: 20,
});

const DEFAULTS = Object.freeze({
  zone: "us-central1-a",
  workerCount: 20,
  slots: 100,
  itemCount: 4_000,
  seed: 1,
  minDurationMs: 5_000,
  maxDurationMs: 120_000,
  failureRate: 0.05,
  killFraction: 0.02,
  pollMs: 500,
  /** A run that settles nothing new for this long has lost items: it ends and says so. */
  stallMs: 180_000,
  report: ".omega/bench/swarm-multihost/p2.json",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function finiteNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be finite.`);
  return number;
}

function integer(value, name, { min = 0 } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min)
    throw new Error(`${name} must be an integer >= ${min}.`);
  return number;
}

/** A deterministic PRNG, so a proof can be replayed from the report's seed. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function normal(next) {
  const a = Math.max(Number.EPSILON, next());
  const b = Math.max(Number.EPSILON, next());
  return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b);
}

/** Generate a clipped lognormal duration, keeping the requested endpoints explicit in the report. */
export function lognormalDuration(
  next,
  minMs = DEFAULTS.minDurationMs,
  maxMs = DEFAULTS.maxDurationMs,
) {
  const min = finiteNumber(minMs, "minMs");
  const max = finiteNumber(maxMs, "maxMs");
  if (!(min > 0 && max >= min)) throw new Error("lognormal bounds must be positive and ordered.");
  const mu = (Math.log(min) + Math.log(max)) / 2;
  const sigma = (Math.log(max) - Math.log(min)) / 4;
  return Math.round(Math.min(max, Math.max(min, Math.exp(mu + sigma * normal(next)))));
}

export function syntheticItems({
  count = DEFAULTS.itemCount,
  seed = DEFAULTS.seed,
  failureRate = DEFAULTS.failureRate,
  minDurationMs = DEFAULTS.minDurationMs,
  maxDurationMs = DEFAULTS.maxDurationMs,
} = {}) {
  const total = integer(count, "count", { min: 1 });
  const rate = finiteNumber(failureRate, "failureRate");
  if (rate < 0 || rate > 1) throw new Error("failureRate must be between 0 and 1.");
  const next = random(integer(seed, "seed"));
  return Array.from({ length: total }, (_, index) => ({
    nodeId: `p2-node-${index}`,
    subtaskId: `p2-item-${index}`,
    kind: "p2.fake",
    payload: {
      objective: `P2 synthetic item ${index}`,
      durationMs: lognormalDuration(next, minDurationMs, maxDurationMs),
      syntheticFailure: next() < rate,
      effectKey: `p2-effect-${index}`,
    },
  }));
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values
    .map((value) => finiteNumber(value, "percentile value"))
    .sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
}

export function evaluateGates(report, gates = P2_GATES) {
  const rss = report.hubRss?.samples ?? [];
  const rssBase = rss.find((sample) => sample.progress >= 0.2)?.rssBytes;
  const rssFraction =
    rssBase === undefined || rssBase === 0
      ? null
      : Math.max(...rss.map((sample) => Math.abs(sample.rssBytes - rssBase) / rssBase));
  const checks = {
    finished: report.stalled !== true,
    noLostItems: report.lostItems === 0,
    noDuplicateDoneEffects: report.duplicateDoneEffects === 0,
    noMissingDoneEffects: (report.missingDoneEffects ?? 0) === 0,
    leaseP99: report.leaseP99Ms !== null && report.leaseP99Ms < gates.leaseP99Ms,
    boardLagP99: report.boardLagP99Ms !== null && report.boardLagP99Ms < gates.boardLagP99Ms,
    hubRss: rssFraction !== null && rssFraction <= gates.hubRssFraction,
    failover: report.failoverMs !== null && report.failoverMs < gates.failoverMs,
    everyWorkerReattached: report.workersReattached === report.workerCount,
    subscriberRate:
      report.subscriberMaxEventsPerSecond !== null &&
      report.subscriberMaxEventsPerSecond <= gates.subscriberEventsPerSecond,
  };
  return {
    checks,
    rssFraction,
    passed: Object.values(checks).every(Boolean),
  };
}

function parseArgs(argv) {
  const options = {
    ...DEFAULTS,
    live: false,
    local: false,
    provision: false,
    provisioned: false,
    directSsh: false,
    sshUser: undefined,
    sshKey: "~/.ssh/google_compute_engine",
    hubUrl: undefined,
    hubHost: undefined,
    project: undefined,
    owner: undefined,
    sourceInstance: undefined,
    operatorToken: undefined,
    swarmToken: undefined,
    workerHosts: [],
    workerCommand: "omega",
    out: DEFAULTS.report,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--live") options.live = true;
    else if (flag === "--local") options.local = true;
    else if (flag === "--min-duration-ms")
      (options.minDurationMs = integer(value, "minDurationMs", { min: 1 })), (index += 1);
    else if (flag === "--max-duration-ms")
      (options.maxDurationMs = integer(value, "maxDurationMs", { min: 1 })), (index += 1);
    else if (flag === "--stall-ms")
      (options.stallMs = integer(value, "stallMs", { min: 1_000 })), (index += 1);
    else if (flag === "--direct-ssh") options.directSsh = true;
    else if (flag === "--ssh-user") (options.sshUser = String(value)), (index += 1);
    else if (flag === "--ssh-key") (options.sshKey = String(value)), (index += 1);
    else if (flag === "--provision") (options.provision = true), (options.provisioned = true);
    else if (flag === "--provisioned") options.provisioned = true;
    else if (flag === "--project") (options.project = String(value)), (index += 1);
    else if (flag === "--owner") (options.owner = String(value)), (index += 1);
    else if (flag === "--zone") (options.zone = String(value)), (index += 1);
    else if (flag === "--hub-url") (options.hubUrl = String(value)), (index += 1);
    else if (flag === "--hub-host") (options.hubHost = String(value)), (index += 1);
    else if (flag === "--source-instance") (options.sourceInstance = String(value)), (index += 1);
    else if (flag === "--operator-token") (options.operatorToken = String(value)), (index += 1);
    else if (flag === "--operator-token-file")
      (options.operatorTokenFile = String(value)), (index += 1);
    else if (flag === "--swarm-token") (options.swarmToken = String(value)), (index += 1);
    else if (flag === "--swarm-token-file") (options.swarmTokenFile = String(value)), (index += 1);
    else if (flag === "--worker-hosts")
      (options.workerHosts = String(value).split(",").filter(Boolean)), (index += 1);
    else if (flag === "--worker-count")
      (options.workerCount = integer(value, "workerCount", { min: 1 })), (index += 1);
    else if (flag === "--slots")
      (options.slots = integer(value, "slots", { min: 1 })), (index += 1);
    else if (flag === "--items")
      (options.itemCount = integer(value, "items", { min: 1 })), (index += 1);
    else if (flag === "--seed") (options.seed = integer(value, "seed")), (index += 1);
    else if (flag === "--poll-ms")
      (options.pollMs = integer(value, "pollMs", { min: 50 })), (index += 1);
    else if (flag === "--out") (options.out = String(value)), (index += 1);
    else if (flag === "--worker-command") (options.workerCommand = String(value)), (index += 1);
    else if (flag === "--help" || flag === "-h") return { ...options, help: true };
    else throw new Error(`Unknown argument ${flag}. Use --help for usage.`);
  }
  return options;
}

function usage() {
  return [
    "P2 multi-host proof",
    "  --live --hub-url https://host:port --hub-host name --worker-hosts name,...",
    "  --operator-token value|--operator-token-file path --swarm-token value|--swarm-token-file path",
    "  --project YOUR_PROJECT --zone us-central1-a --worker-count 20 --slots 100 --items 4000",
    "  --direct-ssh --ssh-user name uses the controller VM's OS Login key for instance IPs, avoiding a second gcloud control plane.",
    "  --provision --owner name --source-instance name creates SPOT e2-standard-8/e2-standard-4 instances labelled owner=<name> and deletes them in finally.",
    "  --local runs one hub and --worker-count workers as processes of this computer, on this repository's build.",
    "  --min-duration-ms 5000 --max-duration-ms 120000 --stall-ms 180000 set the items' length and when a run is given up.",
    "  --provisioned enables deletion of the named hub and workers in the cleanup guard.",
    "  Without --live, prints the deterministic work-item plan and exits without network or cloud calls.",
  ].join("\n");
}

async function tokenOf(options, valueName, fileName) {
  const direct = options[valueName];
  if (direct !== undefined && direct.trim() !== "") return direct.trim();
  const file = options[fileName];
  if (file === undefined)
    throw new Error(
      `Pass --${valueName.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} or its token file.`,
    );
  const value = (await readFile(file, "utf8")).trim();
  if (value === "") throw new Error(`${file} is empty.`);
  return value;
}

async function postJson(url, body, token) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    parsed = { text };
  }
  if (!response.ok)
    throw Object.assign(
      new Error(`${response.status} from ${url}: ${JSON.stringify(parsed).slice(0, 500)}`),
      { status: response.status },
    );
  return parsed;
}

/** Whether a call failed because the hub is away or still starting, which a run that kills its hub waits out. */
function hubAway(error) {
  return (
    error?.status === undefined || error.status >= 500 || /shard_not_owned/u.test(error.message)
  );
}

/**
 * One call that may be made again: a pooled connection that the hub just closed drops a request before the hub reads it.
 * Every call of the loop is safe to repeat (an item is queued once under its key). `onRetry` counts them for the report.
 */
async function again(call, onRetry, forMs = 30_000) {
  const deadline = Date.now() + forMs;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (error?.status !== undefined || Date.now() > deadline) throw error;
      onRetry(error);
      await sleep(250);
    }
  }
}

async function waitForHub(baseUrl, forMs) {
  const deadline = Date.now() + forMs;
  while (!(await hubHealthy(baseUrl))) {
    if (Date.now() > deadline)
      throw new Error(`The hub at ${baseUrl} did not answer in ${forMs} ms.`);
    await sleep(200);
  }
}

async function gcloud(options, instance, command) {
  if (options.directSsh) {
    const key = options.sshKey.replace(/^~(?=$|\/)/u, process.env.HOME ?? "~");
    return execFileAsync(
      "ssh",
      [
        "-i",
        key,
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        `${options.sshUser}@${instance}`,
        command,
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
  }
  const args = [
    "compute",
    "ssh",
    instance,
    `--project=${options.project}`,
    `--zone=${options.zone}`,
    "--tunnel-through-iap",
    "--quiet",
    "--command",
    command,
  ];
  return execFileAsync("gcloud", args, { maxBuffer: 4 * 1024 * 1024 });
}

async function deleteInstances(options, instances) {
  const names = instances.filter(Boolean);
  if (names.length === 0) return;
  await execFileAsync(
    "gcloud",
    [
      "compute",
      "instances",
      "delete",
      ...names,
      `--project=${options.project}`,
      `--zone=${options.zone}`,
      "--quiet",
    ],
    { maxBuffer: 1 * 1024 * 1024 },
  );
}

async function provisionInstances(options) {
  const hubHost = options.hubHost ?? "swarm-p2-hub";
  const workerHosts =
    options.workerHosts.length > 0
      ? options.workerHosts
      : Array.from(
          { length: options.workerCount },
          (_, index) => `swarm-p2-w${String(index + 1).padStart(2, "0")}`,
        );
  const names = [hubHost, ...workerHosts];
  for (const [index, name] of names.entries()) {
    const machineType = index === 0 ? "e2-standard-8" : "e2-standard-4";
    await execFileAsync(
      "gcloud",
      [
        "compute",
        "instances",
        "create",
        name,
        `--source-instance=${options.sourceInstance}`,
        `--source-instance-zone=${options.zone}`,
        `--machine-type=${machineType}`,
        "--provisioning-model=SPOT",
        "--instance-termination-action=DELETE",
        "--maintenance-policy=TERMINATE",
        "--no-restart-on-failure",
        `--labels=owner=${options.owner},ephemeral=true`,
        `--project=${options.project}`,
        `--zone=${options.zone}`,
      ],
      { maxBuffer: 1 * 1024 * 1024 },
    );
  }
  return { hubHost, workerHosts, names };
}

async function startWorker(options, host, index, swarmToken) {
  const runDir = "/tmp/swarm-p2";
  const workerId = `p2-worker-${String(index + 1).padStart(2, "0")}`;
  const command = [
    "set -eu",
    "export OMEGA_TELEMETRY=0 DO_NOT_TRACK=1 OMEGA_SWARM_P2=1",
    `mkdir -p ${runDir}`,
    `printf '%s\\n' ${shellQuote(swarmToken)} > ${runDir}/token`,
    "while :; do",
    `  ${options.workerCommand} worker --swarm ${shellQuote(options.hubUrl)} --swarm-id p2 --join-token \"$(cat ${runDir}/token)\" --slots ${options.slots} --labels pool=p2 --fake-executor --watch --worker-id ${workerId} --json > ${runDir}/${workerId}.log 2>&1 &`,
    "  child=$!",
    `  printf '%s\\n' \"$child\" > ${runDir}/${workerId}.pid`,
    '  wait "$child" || true',
    "  sleep 1",
    "done",
  ].join("\n");
  await gcloud(
    options,
    host,
    `nohup bash -lc ${shellQuote(command)} >${runDir}/${workerId}.supervisor.log 2>&1 </dev/null &`,
  );
  return { host, workerId };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function killWorker(options, worker) {
  await gcloud(
    options,
    worker.host,
    `pid=$(cat /tmp/swarm-p2/${worker.workerId}.pid); kill -9 "$pid"`,
  );
}

async function killHub(options) {
  if (options.hubHost === undefined) throw new Error("--hub-host is required to kill the hub.");
  await gcloud(options, options.hubHost, 'pid=$(cat /tmp/swarm-p2/hub.pid); kill -9 "$pid"');
}

async function hubHealthy(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function hubRss(options) {
  if (options.hubHost === undefined) return null;
  try {
    const { stdout } = await gcloud(
      options,
      options.hubHost,
      'pid=$(cat /tmp/swarm-p2/hub.pid); ps -o rss= -p "$pid"',
    );
    const kb = Number(stdout.trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

/** The most events in any span of `windowMs`, per second. */
export function peakRate(times, windowMs = 5_000) {
  let first = 0;
  let most = 0;
  for (let last = 0; last < times.length; last += 1) {
    while (times[last] - times[first] >= windowMs) first += 1;
    most = Math.max(most, last - first + 1);
  }
  return most / (windowMs / 1_000);
}

/**
 * A viewer of the board, as the terminal and Studio follow it: it connects again from its last event, and notes when
 * each frame came and how old the board's news was then.
 */
function boardViewer(url, token) {
  const controller = new AbortController();
  const viewer = { times: [], lagMs: [], resyncs: 0, connections: 0, controller };
  let lastEventId;
  const read = async () => {
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "text/event-stream",
        ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
      },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null)
      throw new Error(`viewer received ${response.status}`);
    viewer.connections += 1;
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const lines = frame.split("\n");
        const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
        if (event === undefined) continue;
        const id = lines.find((line) => line.startsWith("id: "))?.slice(4);
        const now = Date.now();
        viewer.times.push(now);
        if (event === "resync") viewer.resyncs += 1;
        const data = JSON.parse(lines.find((line) => line.startsWith("data: ")).slice(6));
        // The first snapshot after connecting tells old news by design; every later frame has to be fresh.
        const news =
          event === "snapshot"
            ? data.resync
              ? data.snapshot.latestEventAt
              : null
            : data.timestamp;
        if (typeof news === "string" && viewer.reconnected !== true)
          viewer.lagMs.push(Math.max(0, now - Date.parse(news)));
        viewer.reconnected = false;
        if (id !== undefined) lastEventId = id;
      }
    }
  };
  (async () => {
    while (!controller.signal.aborted) {
      viewer.reconnected = true;
      await read().catch((error) => {
        if (!controller.signal.aborted) viewer.error = error.message;
      });
      if (!controller.signal.aborted) await sleep(500);
    }
  })();
  return viewer;
}

/** The flags a live run cannot guess: whose project it bills, who owns the VMs, which login it uses. */
export function missingLiveFlags(options) {
  const missing = (names) =>
    names
      .filter((name) => {
        const value = options[name.replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())];
        return typeof value !== "string" || value.trim() === "";
      })
      .map((name) => `--${name}`);
  return missing([
    ...(options.directSsh && !options.provisioned ? [] : ["project"]),
    ...(options.directSsh ? ["ssh-user"] : []),
    ...(options.provision ? ["owner", "source-instance"] : []),
  ]);
}

/** The proof's own machines, reached over SSH. */
async function remoteMachines(options, swarmToken) {
  const missing = missingLiveFlags(options);
  if (missing.length > 0) throw new Error(`Live mode needs ${missing.join(", ")}.`);
  let created = [];
  if (options.provision) {
    const provisioned = await provisionInstances(options);
    options.hubHost = provisioned.hubHost;
    options.workerHosts = provisioned.workerHosts;
    created = provisioned.names;
  } else if (options.provisioned) {
    created = [options.hubHost, ...options.workerHosts];
  }
  const close = () => (options.provisioned ? deleteInstances(options, created) : Promise.resolve());
  if (!options.hubUrl || options.workerHosts.length !== options.workerCount) {
    await close();
    throw new Error(
      `--hub-url and exactly ${options.workerCount} --worker-hosts are required in live mode.`,
    );
  }
  const workers = new Map(
    options.workerHosts.map((host, index) => [
      `p2-worker-${String(index + 1).padStart(2, "0")}`,
      { host, index },
    ]),
  );
  return {
    hubUrl: options.hubUrl.replace(/\/$/u, ""),
    workerIds: [...workers.keys()],
    startWorker: (workerId) => {
      const { host, index } = workers.get(workerId);
      return startWorker(options, host, index, swarmToken);
    },
    killWorker: (workerId) => killWorker(options, { host: workers.get(workerId).host, workerId }),
    killHub: () => killHub(options),
    hubRss: () => hubRss(options),
    close,
  };
}

async function runLive(options) {
  const operatorToken = options.local
    ? randomBytes(32).toString("hex")
    : await tokenOf(options, "operatorToken", "operatorTokenFile");
  const swarmToken = options.local
    ? randomBytes(32).toString("hex")
    : await tokenOf(options, "swarmToken", "swarmTokenFile");
  const machines = options.local
    ? await localMachine({ ...options, operatorToken, swarmToken })
    : await remoteMachines(options, swarmToken);
  const baseUrl = machines.hubUrl;
  const swarm = `${baseUrl}/swarm/v1/swarms/p2`;
  const items = syntheticItems({
    count: options.itemCount,
    seed: options.seed,
    minDurationMs: options.minDurationMs,
    maxDurationMs: options.maxDurationMs,
  });
  const runStartedAt = Date.now();
  const report = {
    proof: options.local ? "P2 loop on one machine (not the multi-host proof)" : "P2",
    machines: options.local ? 1 : options.workerCount + 1,
    executor: "$0 deterministic fake executor",
    generatedAt: new Date().toISOString(),
    config: {
      ...(options.local
        ? {}
        : { project: options.project, zone: options.zone, hub: options.hubHost }),
      workers: options.workerCount,
      slots: options.slots,
      items: items.length,
      durationMs: [options.minDurationMs, options.maxDurationMs],
      failureRate: DEFAULTS.failureRate,
      killFraction: DEFAULTS.killFraction,
    },
    workerCount: options.workerCount,
    stalled: false,
    lostItems: 0,
    duplicateDoneEffects: 0,
    missingDoneEffects: 0,
    leaseP99Ms: null,
    boardLagP99Ms: null,
    failoverMs: null,
    workersReattached: 0,
    subscriberMaxEventsPerSecond: null,
    subscribers: [],
    hubRss: { samples: [] },
    settled: { done: 0, failed: 0 },
    /** Why items failed: the injected failures, and whatever else. */
    injectedFailures: items.filter((item) => item.payload.syntheticFailure).length,
    failures: {},
    /** Calls made again after a dropped connection, before the hub was killed. */
    droppedCalls: {},
    gates: null,
  };
  const leaseMs = [];
  const viewers = [];
  const doneKeys = new Set();
  const resultKeys = new Set();
  const reattached = new Set();
  let after = -1;
  let killedAt = null;

  const onRetry = (error) => {
    const why = String(error?.cause?.code ?? error?.message ?? error);
    report.droppedCalls[why] = (report.droppedCalls[why] ?? 0) + 1;
  };

  /** One pass over the hub. It throws while the hub is away. */
  const pass = async () => {
    const leaseProbeStart = performance.now();
    await postJson(
      `${baseUrl}/swarm/v1/lease`,
      { swarmId: "p2", workerId: "p2-probe", labels: { role: "none" }, waitMs: 0 },
      swarmToken,
    );
    leaseMs.push(performance.now() - leaseProbeStart);
    if (killedAt !== null && report.failoverMs === null) report.failoverMs = Date.now() - killedAt;
    for (;;) {
      const text = await getText(`${swarm}/results?after=${after}`, operatorToken);
      const results = [...text.matchAll(/^event: result\ndata: (.+)$/gmu)].map((match) =>
        JSON.parse(match[1]),
      );
      for (const result of results) {
        after = Math.max(after, result.sequence);
        countResult(result);
      }
      if (results.length === 0) break;
    }
    if (killedAt !== null && reattached.size < options.workerCount) {
      const { busyWorkers } = JSON.parse(await getText(`${swarm}/demand`, swarmToken));
      for (const workerId of busyWorkers)
        if (machines.workerIds.includes(workerId)) reattached.add(workerId);
    }
  };
  const countResult = (result) => {
    const again = resultKeys.has(result.taskId);
    resultKeys.add(result.taskId);
    if (result.status !== "done") {
      if (!again) {
        report.settled.failed += 1;
        const why = String(result.error ?? "no reason").slice(0, 120);
        report.failures[why] = (report.failures[why] ?? 0) + 1;
      }
      return;
    }
    if (again) report.duplicateDoneEffects += 1;
    else report.settled.done += 1;
    const effectKey = effectKeyOf(result);
    if (effectKey === undefined) report.missingDoneEffects += 1;
    else if (doneKeys.has(effectKey) && !again) report.duplicateDoneEffects += 1;
    doneKeys.add(effectKey);
  };

  try {
    await waitForHub(baseUrl, 60_000);
    await again(
      () =>
        postJson(`${baseUrl}/swarm/v1/swarms`, { swarmId: "p2", token: swarmToken }, operatorToken),
      onRetry,
    );
    // Only now: a viewer that asks before the swarm exists is refused.
    for (const name of ["terminal", "studio"])
      viewers.push({
        name,
        ...{ viewer: boardViewer(`${swarm}/events?view=summary`, swarmToken) },
      });
    await Promise.all(machines.workerIds.map((workerId) => machines.startWorker(workerId)));
    for (let at = 0; at < items.length; at += 32)
      await Promise.all(
        items.slice(at, at + 32).map((item) =>
          again(
            () =>
              postJson(
                `${swarm}/enqueue`,
                {
                  nodeId: item.nodeId,
                  subtaskId: item.subtaskId,
                  kind: item.kind,
                  payload: item.payload,
                  labels: { pool: "p2" },
                  maxAttempts: 3,
                },
                operatorToken,
              ),
            onRetry,
          ),
        ),
      );
    let sampledAt = 0;
    let settledAt = Date.now();
    while (resultKeys.size < items.length) {
      const before = resultKeys.size;
      try {
        await (killedAt === null ? again(pass, onRetry) : pass());
      } catch (error) {
        if (killedAt === null || !hubAway(error)) throw error;
      }
      if (resultKeys.size > before) settledAt = Date.now();
      else if (Date.now() - settledAt > options.stallMs) {
        report.stalled = true;
        break;
      }
      const progress = resultKeys.size / items.length;
      if (progress >= sampledAt + 0.1 || (progress === 1 && sampledAt < 1)) {
        const rssBytes = await machines.hubRss().catch(() => null);
        if (rssBytes !== null && rssBytes > 0)
          report.hubRss.samples.push({ progress, rssBytes, at: Date.now() });
        sampledAt = Math.floor(progress * 10) / 10;
      }
      if (killedAt === null && progress >= 0.5) {
        const killCount = Math.max(1, Math.ceil(options.workerCount * DEFAULTS.killFraction));
        await Promise.all(
          machines.workerIds.slice(0, killCount).map((id) => machines.killWorker(id)),
        );
        killedAt = Date.now();
        await machines.killHub();
      }
      await sleep(options.pollMs);
    }
    report.lostItems = items.length - resultKeys.size;
    report.leaseP99Ms = percentile(leaseMs, 99);
    report.workersReattached = reattached.size;
    report.subscribers = viewers.map(({ name, viewer }) => ({
      name,
      events: viewer.times.length,
      connections: viewer.connections,
      resyncs: viewer.resyncs,
      peakEventsPerSecond: peakRate(viewer.times),
      lagP99Ms: percentile(viewer.lagMs, 99),
      ...(viewer.error === undefined ? {} : { lastError: viewer.error }),
    }));
    // A viewer that heard nothing measured nothing.
    if (report.subscribers.every((viewer) => viewer.events > 0 && viewer.lagP99Ms !== null)) {
      report.subscriberMaxEventsPerSecond = Math.max(
        ...report.subscribers.map((viewer) => viewer.peakEventsPerSecond),
      );
      report.boardLagP99Ms = Math.max(...report.subscribers.map((viewer) => viewer.lagP99Ms));
    }
    report.gates = evaluateGates(report);
    report.durationMs = Date.now() - runStartedAt;
    return report;
  } finally {
    for (const { viewer } of viewers) viewer.controller.abort();
    await machines.close().catch((error) => {
      report.cleanupError = error instanceof Error ? error.message : String(error);
    });
  }
}

async function getText(url, token) {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  if (!response.ok)
    throw Object.assign(new Error(`${response.status} from ${url}: ${text.slice(0, 500)}`), {
      status: response.status,
    });
  return text;
}

function effectKeyOf(result) {
  if (typeof result.result?.effectKey === "string") return result.result.effectKey;
  try {
    const { effectKey } = JSON.parse(result.result?.artifact);
    return typeof effectKey === "string" ? effectKey : undefined;
  } catch {
    return undefined;
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }
  if (!options.live && !options.local) {
    const items = syntheticItems({ count: options.itemCount, seed: options.seed });
    const failures = items.filter((item) => item.payload.syntheticFailure).length;
    console.log(
      JSON.stringify(
        {
          mode: "plan",
          executor: "$0 deterministic fake executor",
          items: items.length,
          failures,
          seed: options.seed,
          durationMs: [
            Math.min(...items.map((item) => item.payload.durationMs)),
            Math.max(...items.map((item) => item.payload.durationMs)),
          ],
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const report = await runLive(options);
  await mkdir(dirname(resolve(options.out)), { recursive: true });
  await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report, null, 2));
  return report.gates?.passed === true ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const cause = error?.cause?.code ?? error?.cause?.message;
    const message = error instanceof Error ? error.message : String(error);
    console.error(cause === undefined ? message : `${message} (${cause})`);
    process.exitCode = 2;
  }
}
