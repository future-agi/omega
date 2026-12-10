import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";

// Synthetic cgroup files and loopback HTTP, except the explicitly named real-worker test.
// No provider, external service, real container or host resource totals are used.
const TOKEN = Buffer.alloc(32, 25).toString("base64url");
const WORKER = ["omega_worker_up", "omega_worker_starts_total", "omega_worker_runs_in_flight"] as const;
const CONTAINER = ["omega_container_memory_limit_bytes", "omega_container_memory_usage_bytes", "omega_container_cpu_quota_cores",
  "omega_container_cpu_usage_seconds_total", "omega_container_cpu_throttled_seconds_total"] as const;
const LEGACY = ["omega_process_cpu_user_seconds_total", "omega_process_cpu_system_seconds_total", "omega_process_resident_memory_bytes",
  "omega_process_heap_used_bytes", "omega_process_heap_total_bytes", "omega_http_response_duration_seconds_count",
  "omega_http_response_duration_seconds_sum", "omega_http_responses_aborted_total", "omega_http_responses_success_total",
  "omega_http_responses_error_total", "omega_http_responses_other_total"] as const;
type Stats = Record<string, unknown>;
type Worker = { readonly state: string; readonly generation: number; readonly inFlight: number };
// Local structural options let the frozen tests collect on BASE without importing new symbols.
type FixtureOptions = { worker?: () => Worker; cgroupRoot?: string; cgroupSelfFile?: string; cgroupMount?: string; env?: NodeJS.ProcessEnv };
const cleanups: Array<() => void | Promise<void>> = [];
const LIMITED = {
  "memory.max": "1048576\n", "memory.current": "262144\n", "cpu.max": "200000 100000\n",
  "cpu.stat": "usage_usec 2500000\nuser_usec 2000000\nsystem_usec 500000\nnr_periods 10\nnr_throttled 2\nthrottled_usec 125000\n"
};
const VALUES = {
  omega_container_memory_limit_bytes: 1048576, omega_container_memory_usage_bytes: 262144,
  omega_container_cpu_quota_cores: 2, omega_container_cpu_usage_seconds_total: 2.5,
  omega_container_cpu_throttled_seconds_total: 0.125
};

afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function fixture(files: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-container-metrics-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  for (const [name, value] of Object.entries(files)) writeFileSync(path.join(root, name), value);
  return root;
}

function exchange(url: string, pathname: string, accept = "text/plain") {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(`${url}${pathname}`, { agent: false, headers: { authorization: `Bearer ${TOKEN}`, accept } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
}

async function serve(options: FixtureOptions = {}) {
  // A self-cgroup fixture exercises path resolution; otherwise pin an empty root so the host's cgroup never leaks in.
  const cgroupRoot = options.cgroupSelfFile === undefined ? options.cgroupRoot ?? fixture() : undefined;
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ runs: { succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0 }, lifecycle: { count: 0, sumSeconds: 0 }, queue: { pending: 0, running: 0 } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: TOKEN },
    origins: new ServeOriginPolicy([]), studioPage: false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, ...{ ...options, ...(cgroupRoot === undefined ? {} : { cgroupRoot }) }
  });
  cleanups.push(() => front.close(100));
  const send = (pathname: string, accept?: string) => exchange(`http://127.0.0.1:${front.port}`, pathname, accept);
  const sample = async () => {
    const json = await send("/metrics/runtime", "application/json");
    const text = await send("/metrics/runtime");
    expect(json.status).toBe(200);
    expect(text.status).toBe(200);
    return { stats: JSON.parse(json.body) as Stats, text: text.body };
  };
  return { send, sample };
}

function absent(stats: Stats, text: string, names: readonly string[]) {
  for (const name of names) {
    expect(Object.hasOwn(stats, name), name).toBe(false);
    expect(text).not.toContain(name); // No sample, HELP or TYPE for unavailable fields.
  }
}

function metric(text: string, name: string, value: number, type: "gauge" | "counter", scope: "worker" | "container") {
  expect(text.split("\n").filter((line) => line.startsWith(`${name} `))).toEqual([`${name} ${value}`]);
  expect(text).toContain(`# TYPE ${name} ${type}\n`);
  const help = text.split("\n").filter((line) => line.startsWith(`# HELP ${name} `));
  expect(help).toHaveLength(1);
  expect(help[0]?.toLowerCase()).toContain(scope);
}

describe("worker, container and instance runtime metrics", () => {
  it("reads ready, starting and failed worker state, generation and in-flight runs on every scrape", async () => {
    let worker: Worker = { state: "ready", generation: 1, inFlight: 0 };
    const f = await serve({ worker: () => worker });
    for (const next of [worker, { state: "starting", generation: 3, inFlight: 2 },
      { state: "failed", generation: 3, inFlight: 0 }, { state: "ready", generation: 3, inFlight: 2 }]) {
      worker = next;
      const { stats, text } = await f.sample();
      const up = worker.state === "ready" ? 1 : 0;
      expect(stats).toMatchObject({ omega_worker_up: up, omega_worker_starts_total: worker.generation, omega_worker_runs_in_flight: worker.inFlight });
      metric(text, WORKER[0], up, "gauge", "worker");
      metric(text, WORKER[1], worker.generation, "counter", "worker");
      metric(text, WORKER[2], worker.inFlight, "gauge", "worker");
    }
  });

  it("CONTROL: omits worker fields and metadata when no callback is supplied", async () => {
    const { stats, text } = await (await serve()).sample();
    absent(stats, text, WORKER);
  });

  it("exports exact cgroup v2 limits and usage in JSON and Prometheus text", async () => {
    const { stats, text } = await (await serve({ cgroupRoot: fixture(LIMITED) })).sample();
    expect(stats).toMatchObject(VALUES);
    for (const [name, value] of Object.entries(VALUES)) metric(text, name, value, name.endsWith("_total") ? "counter" : "gauge", "container");
  });

  it("rereads cgroup files at snapshot time and drops fields that become malformed", async () => {
    const root = fixture(LIMITED);
    const f = await serve({ cgroupRoot: root });
    expect((await f.sample()).stats).toMatchObject(VALUES);
    writeFileSync(path.join(root, "memory.current"), "524288\n");
    writeFileSync(path.join(root, "memory.max"), "broken\n");
    writeFileSync(path.join(root, "cpu.max"), "50000 100000\n");
    const { stats, text } = await f.sample();
    expect(stats).toMatchObject({ omega_container_memory_usage_bytes: 524288, omega_container_cpu_quota_cores: 0.5 });
    metric(text, CONTAINER[1], 524288, "gauge", "container");
    metric(text, CONTAINER[2], 0.5, "gauge", "container");
    absent(stats, text, [CONTAINER[0]]);
  });

  it("omits unlimited memory and CPU limits but preserves observed usage", async () => {
    const root = fixture({ ...LIMITED, "memory.max": "max\n", "cpu.max": "max 100000\n" });
    const { stats, text } = await (await serve({ cgroupRoot: root })).sample();
    absent(stats, text, [CONTAINER[0], CONTAINER[2]]);
    expect(stats).toMatchObject({ omega_container_memory_usage_bytes: 262144, omega_container_cpu_usage_seconds_total: 2.5,
      omega_container_cpu_throttled_seconds_total: 0.125 });
    metric(text, CONTAINER[3], 2.5, "counter", "container");
    metric(text, CONTAINER[4], 0.125, "counter", "container");
  });

  it("reports zero usage and omits a missing cpu.stat counter independently", async () => {
    const root = fixture({ "memory.current": "0\n", "cpu.stat": "usage_usec 0\n" });
    const { stats, text } = await (await serve({ cgroupRoot: root })).sample();
    expect(stats).toMatchObject({ omega_container_memory_usage_bytes: 0, omega_container_cpu_usage_seconds_total: 0 });
    metric(text, CONTAINER[1], 0, "gauge", "container");
    metric(text, CONTAINER[3], 0, "counter", "container");
    absent(stats, text, [CONTAINER[0], CONTAINER[2], CONTAINER[4]]);
  });

  it("CONTROL: keeps missing-root scrapes at 200 without inventing container fields", async () => {
    const { stats, text } = await (await serve({ cgroupRoot: path.join(fixture(), "missing") })).sample();
    absent(stats, text, CONTAINER);
    expect(stats["omega_process_resident_memory_bytes"]).toBeGreaterThan(0);
  });

  it("CONTROL: omits malformed cgroup files rather than coercing them to zero", async () => {
    const root = fixture();
    const f = await serve({ cgroupRoot: root });
    for (const invalid of ["", "-1", "1.5", "NaN", "Infinity", "0x100", "123junk", "1 2", "9".repeat(400)]) {
      for (const name of ["memory.max", "memory.current"]) writeFileSync(path.join(root, name), invalid);
      writeFileSync(path.join(root, "cpu.max"), `${invalid} 100000\n`);
      writeFileSync(path.join(root, "cpu.stat"), `usage_usec ${invalid}\nthrottled_usec ${invalid}\n`);
      const { stats, text } = await f.sample();
      absent(stats, text, CONTAINER);
    }
    for (const invalid of ["200000 0", "200000 -1", "200000", "200000 100000 extra", "0 100000"]) {
      writeFileSync(path.join(root, "cpu.max"), invalid);
      const { stats, text } = await f.sample();
      absent(stats, text, [CONTAINER[2]]);
    }
    writeFileSync(path.join(root, "cpu.stat"), "usage_usec 1\nusage_usec 2\nthrottled_usec 3\n");
    const { stats, text } = await f.sample();
    absent(stats, text, [CONTAINER[3], CONTAINER[4]]);
  });

  it("CONTROL: keeps unreadable cgroup-file scrapes at 200 without host-total fallback", async () => {
    const root = fixture();
    // Directories force a read error even when the proof runs as root; chmod(0) does not.
    for (const name of ["memory.max", "memory.current", "cpu.max", "cpu.stat"]) mkdirSync(path.join(root, name));
    const totalmem = vi.spyOn(os, "totalmem");
    const cpus = vi.spyOn(os, "cpus");
    const { stats, text } = await (await serve({ cgroupRoot: root })).sample();
    absent(stats, text, CONTAINER); // Absence, not merely a value different from host totals.
    expect(totalmem).not.toHaveBeenCalled();
    expect(cpus).not.toHaveBeenCalled();
  });

  it("uses the supplied server environment instance instead of the ambient process", async () => {
    vi.stubEnv("OMEGA_INSTANCE_ID", "ambient-replica");
    const { stats, text } = await (await serve({ env: { OMEGA_INSTANCE_ID: "configured-replica" } })).sample();
    expect(stats["omega_instance_info"]).toEqual({ instance: "configured-replica" });
    expect(text).toContain('omega_instance_info{instance="configured-replica"} 1\n');
    expect(text).toContain("# TYPE omega_instance_info gauge\n");
    expect(text).toMatch(/# HELP omega_instance_info [^\n]*front[^\n]*\n/);
    expect(text).not.toContain("ambient-replica");
  });

  it("uses OMEGA_INSTANCE_ID from process.env when no server environment is supplied", async () => {
    vi.stubEnv("OMEGA_INSTANCE_ID", "process-replica");
    const { stats, text } = await (await serve()).sample();
    expect(stats["omega_instance_info"]).toEqual({ instance: "process-replica" });
    expect(text).toContain('omega_instance_info{instance="process-replica"} 1\n');
  });

  it.each(["unset", "empty"] as const)("falls back to hostname when the server instance is %s", async (kind) => {
    vi.stubEnv("OMEGA_INSTANCE_ID", "must-not-leak-from-process");
    const env = kind === "empty" ? { OMEGA_INSTANCE_ID: "" } : {};
    const { stats, text } = await (await serve({ env })).sample();
    const instance = Array.from(os.hostname()).slice(0, 128).join("");
    expect(stats["omega_instance_info"]).toEqual({ instance });
    expect(text).not.toContain("must-not-leak-from-process");
  });

  it("escapes instance quotes, backslashes and newlines only in Prometheus text", async () => {
    const instance = 'replica"\\\nnext';
    const { stats, text } = await (await serve({ env: { OMEGA_INSTANCE_ID: instance } })).sample();
    expect(stats["omega_instance_info"]).toEqual({ instance });
    expect(text.split("\n").filter((line) => line.startsWith("omega_instance_info")))
      .toEqual(['omega_instance_info{instance="replica\\\"\\\\\\nnext"} 1']);
  });

  it("caps the instance at 128 characters before escaping the label", async () => {
    const instance = "r".repeat(127) + '"\\discarded';
    const { stats, text } = await (await serve({ env: { OMEGA_INSTANCE_ID: instance } })).sample();
    expect(stats["omega_instance_info"]).toEqual({ instance: "r".repeat(127) + '"' });
    expect(text).toContain(`omega_instance_info{instance="${"r".repeat(127)}\\\""} 1\n`);
    expect(text).not.toContain("discarded");
  });

  it("CONTROL: preserves slice 1-2 values, text metadata and retained-run responses", async () => {
    const f = await serve();
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 2500000, system: 500000 });
    vi.spyOn(process, "memoryUsage").mockReturnValue({ rss: 4096, heapUsed: 1024, heapTotal: 2048, external: 0, arrayBuffers: 0 });
    const { stats, text } = await f.sample();
    expect(Object.fromEntries(LEGACY.map((name) => [name, stats[name]]))).toEqual({
      omega_process_cpu_user_seconds_total: 2.5, omega_process_cpu_system_seconds_total: 0.5,
      omega_process_resident_memory_bytes: 4096, omega_process_heap_used_bytes: 1024, omega_process_heap_total_bytes: 2048,
      omega_http_response_duration_seconds_count: 0, omega_http_response_duration_seconds_sum: 0,
      omega_http_responses_aborted_total: 0, omega_http_responses_success_total: 0, omega_http_responses_error_total: 0, omega_http_responses_other_total: 0
    });
    expect(text.startsWith("# HELP omega_process_cpu_user_seconds_total Cumulative user-mode CPU seconds for the front Node process, not its child workers.\n# TYPE omega_process_cpu_user_seconds_total counter\nomega_process_cpu_user_seconds_total 2.5\n")).toBe(true);
    expect(text).toContain("# HELP omega_http_response_duration_seconds Completed front HTTP response duration in seconds; includes streaming and auth wait, excludes aborted responses and metrics scrapes; not execution latency.\n# TYPE omega_http_response_duration_seconds summary\nomega_http_response_duration_seconds_count 0\nomega_http_response_duration_seconds_sum 0\n");
    const retained = await f.send("/metrics", "application/json");
    expect(retained.status).toBe(200);
    expect(JSON.parse(retained.body)).toEqual({
      omega_runs_retained: { succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0 },
      omega_run_queue_depth: 0, omega_run_errors_retained: 0, omega_run_lifecycle_seconds_count: 0, omega_run_lifecycle_seconds_sum: 0,
      omega_runs_pending: 0, omega_runs_running: 0
    });
    const retainedText = await f.send("/metrics");
    expect(retainedText.status).toBe(200);
    for (const name of [...LEGACY, ...WORKER, ...CONTAINER, "omega_instance_info"]) expect(retainedText.body).not.toContain(name);
    expect(retainedText.body).toContain("# HELP omega_runs_retained Retained runs in the current snapshot by status (not lifetime totals).\n# TYPE omega_runs_retained gauge\n");
    expect((await f.sample()).stats["omega_http_response_duration_seconds_count"]).toBe(0);
  });

  it("reads the process's own cgroup v2 directory named by the self cgroup file, not the mount root", async () => {
    const mount = fixture({ "memory.max": "999\n", "memory.current": "999\n", "cpu.max": "900000 100000\n", "cpu.stat": "usage_usec 9\nthrottled_usec 9\n" });
    const own = path.join(mount, "app.slice", "svc.scope");
    mkdirSync(own, { recursive: true });
    for (const [name, value] of Object.entries({ ...LIMITED, "cgroup.type": "domain\n" })) writeFileSync(path.join(own, name), value);
    const self = fixture({ cgroup: "0::/app.slice/svc.scope\n" });
    const { stats, text } = await (await serve({ cgroupSelfFile: path.join(self, "cgroup"), cgroupMount: mount })).sample();
    expect(stats).toMatchObject(VALUES);
    metric(text, CONTAINER[0], VALUES.omega_container_memory_limit_bytes, "gauge", "container");
  });

  it("reads a namespaced container's own cgroup at 0::/ when the kernel marks it as a non-root cgroup", async () => {
    const mount = fixture({ ...LIMITED, "cgroup.type": "domain\n" });
    const self = fixture({ cgroup: "0::/\n" });
    const { stats } = await (await serve({ cgroupSelfFile: path.join(self, "cgroup"), cgroupMount: mount })).sample();
    expect(stats).toMatchObject(VALUES);
  });

  it("CONTROL: omits container fields in the host's root cgroup, which has no cgroup.type", async () => {
    // The host root has cpu.stat (host-wide usage) but no cgroup.type, memory.max or cpu.max.
    const mount = fixture({ "memory.current": "262144\n", "cpu.stat": LIMITED["cpu.stat"] });
    const self = fixture({ cgroup: "0::/\n" });
    const { stats, text } = await (await serve({ cgroupSelfFile: path.join(self, "cgroup"), cgroupMount: mount })).sample();
    absent(stats, text, CONTAINER);
    const nested = path.join(mount, "svc");
    mkdirSync(nested);
    for (const [name, value] of Object.entries(LIMITED)) writeFileSync(path.join(nested, name), value);
    const unmarked = fixture({ cgroup: "0::/svc\n" });
    const second = await (await serve({ cgroupSelfFile: path.join(unmarked, "cgroup"), cgroupMount: mount })).sample();
    absent(second.stats, second.text, CONTAINER);
  });

  it("CONTROL: omits container fields when the self cgroup file has no cgroup v2 line", async () => {
    const mount = fixture(LIMITED);
    const self = fixture({ cgroup: "12:memory:/app\n11:cpu,cpuacct:/app\n" });
    const { stats, text } = await (await serve({ cgroupSelfFile: path.join(self, "cgroup"), cgroupMount: mount })).sample();
    absent(stats, text, CONTAINER);
  });

  it("CONTROL: omits container fields when the self cgroup path is missing or leaves the mount", async () => {
    const mount = fixture(LIMITED);
    for (const line of ["0::/../outside\n", "0::relative\n", "0::/app/../../outside\n"]) {
      const self = fixture({ cgroup: line });
      const { stats, text } = await (await serve({ cgroupSelfFile: path.join(self, "cgroup"), cgroupMount: mount })).sample();
      absent(stats, text, CONTAINER);
    }
    const { stats, text } = await (await serve({ cgroupSelfFile: path.join(fixture(), "missing"), cgroupMount: mount })).sample();
    absent(stats, text, CONTAINER);
  });

  it("wires the real Studio worker and server environment through startAgentServer", async () => {
    const root = fixture();
    vi.stubEnv("OMEGA_INSTANCE_ID", "ambient-not-server");
    const handle = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      port: 0, token: TOKEN, storePath: path.join(root, "studio.sqlite"),
      env: { ...process.env, OMEGA_INSTANCE_ID: "real-worker-replica" }
    });
    cleanups.push(async () => { await handle.close(); });
    expect(handle.worker.info()).toMatchObject({ state: "ready", generation: 1 });
    const reply = await exchange(handle.url, "/metrics/runtime", "application/json");
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ omega_worker_up: 1, omega_worker_starts_total: 1,
      omega_worker_runs_in_flight: 0, omega_instance_info: { instance: "real-worker-replica" } });
    const text = await exchange(handle.url, "/metrics/runtime");
    expect(text.status).toBe(200);
    metric(text.body, WORKER[0], 1, "gauge", "worker");
    metric(text.body, WORKER[1], 1, "counter", "worker");
    metric(text.body, WORKER[2], 0, "gauge", "worker");
  });
});
