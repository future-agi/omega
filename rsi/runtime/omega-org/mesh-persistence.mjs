import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withSyncFileLock } from "../../components/sync-file-lock.mjs";
import { loadJson, writeJsonAtomic } from "./json-store.mjs";

export const ORG_MESH_PERSISTENCE_PROTOCOL = "omega-org-mesh/v1";

function processIsAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

export function createOrgMeshPersistence({
  meshFile,
  teamId = 0,
  env = process.env,
  processPid = process.pid,
  stamp = (value) => value,
  now = () => new Date(),
} = {}) {
  if (!meshFile) throw new TypeError("meshFile is required");

  return function persistOrgMeshSnapshot({
    task,
    roster,
    stats,
    messages,
    meshFile: requestedMeshFile = meshFile,
    workerId: requestedWorkerId = null,
    workerPid: requestedWorkerPid = null,
    runStartedAt: requestedRunStartedAt = null,
    updatedAt: requestedUpdatedAt = null,
    workerAlive: requestedWorkerAlive = null,
  } = {}) {
    const updatedAt = requestedUpdatedAt || now().toISOString();
    const workerId = requestedWorkerId || (String(env.OMEGA_FLEET_TEAM_KEY || ("team-" + teamId)) + ":pid-" + processPid);
    const explicitWorkerPid = requestedWorkerPid == null || requestedWorkerPid === "" ? NaN : Number(requestedWorkerPid);
    const workerPid = Number.isFinite(explicitWorkerPid) && explicitWorkerPid > 0 ? explicitWorkerPid : processPid;
    const runStartedAt = requestedRunStartedAt == null ? String(env.OMEGA_FLEET_RUN_STARTED_AT || "") : String(requestedRunStartedAt || "");
    const workerAlive = typeof requestedWorkerAlive === "function" ? requestedWorkerAlive : processIsAlive;
    const snapshot = {
      workerId,
      team: teamId,
      pid: workerPid,
      runStartedAt,
      matrixId: String(env.OMEGA_MATRIX_ID || ""),
      task: String(task || ""),
      updatedAt,
      roster: Array.isArray(roster) ? roster : [],
      stats: stats && typeof stats === "object" ? stats : {},
      messages: (Array.isArray(messages) ? messages : []).slice(-60).map((message) => ({
        from: message && message.from,
        to: message && message.to,
        content: String(message && message.content || "").slice(0, 300),
        task: String(task || ""),
        team: teamId,
        workerId,
        ts: updatedAt,
      })),
    };

    return withSyncFileLock(requestedMeshFile + ".lock", () => {
      const previous = loadJson(requestedMeshFile, {});
      const workers = previous && previous.workers && typeof previous.workers === "object" ? { ...previous.workers } : {};
      workers[workerId] = snapshot;
      const cutoff = Date.now() - Math.max(60000, Number(env.OMEGA_ORG_MESH_WORKER_TTL_MS || 86400000));
      const retained = Object.values(workers)
        .filter((entry) => {
          if (!entry || Date.parse(entry.updatedAt || 0) < cutoff) return false;
          if (entry.workerId === workerId) return true;
          if (runStartedAt && entry.runStartedAt && String(entry.runStartedAt) !== runStartedAt) return false;
          const pid = Number(entry.pid);
          return Number.isFinite(pid) && pid > 0 && workerAlive(pid);
        })
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
        .slice(0, Math.max(1, Number(env.OMEGA_ORG_MESH_MAX_WORKERS || 64)));
      const retainedWorkers = Object.fromEntries(retained.map((entry) => [entry.workerId, entry]));
      const aggregateMessages = retained.flatMap((entry) => Array.isArray(entry.messages) ? entry.messages : [])
        .sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")))
        .slice(-Math.max(60, Number(env.OMEGA_ORG_MESH_MAX_MESSAGES || 240)));
      const document = stamp({
        protocol: ORG_MESH_PERSISTENCE_PROTOCOL,
        updatedAt,
        task: snapshot.task,
        roster: snapshot.roster,
        stats: snapshot.stats,
        messages: aggregateMessages,
        workerCount: retained.length,
        workers: retainedWorkers,
      }, { artifactKind: "omega-org-mesh" });
      writeJsonAtomic(requestedMeshFile, document);
      return document;
    }, {
      timeoutMs: Math.max(1000, Number(env.OMEGA_BRAIN_LOCK_TIMEOUT_MS || 120000)),
      staleMs: Math.max(60000, Number(env.OMEGA_BRAIN_LOCK_STALE_MS || 600000)),
    });
  };
}

export function runMeshPersistenceSelftest() {
  const root = mkdtempSync(resolve(tmpdir(), "omega-org-mesh-test-"));
  const meshFile = resolve(root, "mesh.json");
  const persist = createOrgMeshPersistence({ meshFile, teamId: 1, env: {}, stamp: (value) => value });
  const firstAt = new Date().toISOString();
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass++;
    else {
      fail++;
      console.error("[mesh-persistence-selftest] FAIL " + name);
    }
  };
  try {
    persist({ task: "tb2:first", roster: ["lead"], stats: { delivered: 1 }, messages: [{ from: "lead", to: "reviewer", content: "inspect" }], workerId: "all-0:pid-101", workerPid: 101, runStartedAt: "run-a", updatedAt: firstAt, workerAlive: () => true });
    persist({ task: "matrix:goal", roster: ["architect"], stats: { delivered: 1 }, messages: [{ from: "architect", to: "matrix", content: "hold" }], workerId: "matrix-0:pid-202", workerPid: 202, runStartedAt: "run-a", updatedAt: new Date(Date.now() + 1000).toISOString(), workerAlive: () => true });
    let document = loadJson(meshFile, {});
    ok("writes v1 aggregate", document.protocol === ORG_MESH_PERSISTENCE_PROTOCOL && document.workerCount === 2);
    ok("retains both workers", Object.keys(document.workers || {}).sort().join(",") === "all-0:pid-101,matrix-0:pid-202");
    ok("aggregates worker messages", document.messages.length === 2);
    ok("keeps root compatibility view", document.task === "matrix:goal" && Array.isArray(document.roster) && document.roster[0] === "architect");

    persist({ task: "tb2:second", roster: ["lead"], stats: { delivered: 2 }, messages: [{ from: "lead", to: "reviewer", content: "verified" }], workerId: "all-0:pid-101", workerPid: 101, runStartedAt: "run-a", updatedAt: new Date(Date.now() + 2000).toISOString(), workerAlive: () => true });
    document = loadJson(meshFile, {});
    ok("updates one worker without deleting peers", document.workerCount === 2 && document.workers["all-0:pid-101"].task === "tb2:second");
    ok("replaces stale worker message snapshot", document.messages.some((row) => row.content === "verified") && !document.messages.some((row) => row.content === "inspect"));

    persist({ task: "tb2:new-run", roster: ["lead"], stats: {}, messages: [], workerId: "all-0:pid-303", workerPid: 303, runStartedAt: "run-b", updatedAt: new Date(Date.now() + 3000).toISOString(), workerAlive: () => true });
    document = loadJson(meshFile, {});
    ok("new run prunes prior-run workers", document.workerCount === 1 && !!document.workers["all-0:pid-303"]);

    persist({ task: "matrix:new-run", roster: ["architect"], stats: {}, messages: [], workerId: "matrix-0:pid-404", workerPid: 404, runStartedAt: "run-b", updatedAt: new Date(Date.now() + 4000).toISOString(), workerAlive: () => true });
    persist({ task: "tb2:new-run-updated", roster: ["lead"], stats: {}, messages: [], workerId: "all-0:pid-303", workerPid: 303, runStartedAt: "run-b", updatedAt: new Date(Date.now() + 5000).toISOString(), workerAlive: (pid) => Number(pid) === 303 });
    document = loadJson(meshFile, {});
    ok("dead same-run worker is pruned", document.workerCount === 1 && !document.workers["matrix-0:pid-404"]);

    const defaultPidFile = resolve(root, "default-pid.json");
    persist({ task: "tb2:default", roster: [], stats: {}, messages: [], meshFile: defaultPidFile, workerId: "all-0:default", runStartedAt: "run-default", updatedAt: new Date(Date.now() + 6000).toISOString() });
    ok("omitted pid uses process pid", loadJson(defaultPidFile, {}).workers?.["all-0:default"]?.pid === process.pid);
    ok("releases lock", !existsSync(meshFile + ".lock") && !existsSync(meshFile + ".lock.recovery"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[mesh-persistence-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMeshPersistenceSelftest() ? 0 : 1;
}
