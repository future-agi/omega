import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownField, regExpTest } from "./own-fields.js";
import { runsCommand } from "./runs-command.js";
import { runsSearchCommand } from "./runs-search.js";

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-search-token-0123456789";
interface FakeRun { id: string; status: string; entry: string | null; thread?: string | null; createdAt?: string; tokens?: number; usd?: number | null; wallMs?: number; tools?: string[]; models?: string[]; error?: string; feedback?: { key: string; score: number | boolean | null; value: string | number | boolean | null }[]; unreadable?: boolean }
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(runs: FakeRun[], pageCap = 1000, afterList?: (calls: number) => void) {
  const root = fileURLToPath(new URL("../../../.omega/runs-search/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: string[] = [], reads = new Map<string, number>();
  let inFlight = 0, peak = 0, listCalls = 0;
  const byId = new Map(runs.map((run) => [run.id, run]));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    seen.push(`${req.url ?? ""}`);
    const send = (body: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const parts = url.pathname.split("/");
    if (url.pathname === "/studio/v1/runs") {
      listCalls++; setImmediate(() => afterList?.(listCalls));
      const statuses = url.searchParams.get("status")?.split(","), offset = Number(url.searchParams.get("offset") ?? 0), limit = Math.min(pageCap, Number(url.searchParams.get("limit") ?? 1000));
      const withKey = url.searchParams.get("feedbackKey"), withValue = url.searchParams.get("feedbackValue");
      const matching = runs.filter((run) => (statuses === undefined || statuses.includes(run.status))
        && (withKey === null || run.feedback?.some((item) => item.key === withKey && (withValue === null || String(item.value) === withValue)) === true));
      const page = matching.slice(offset, offset + limit), next = offset + page.length;
      return send({ runs: page.map((run) => ({ id: run.id, workflowId: "workflow", traceId: "t", status: run.status, createdAt: run.createdAt ?? "2026-06-01T10:00:00Z", updatedAt: "2026-06-01T10:05:00Z", lastCheckpointId: null, threadId: run.thread ?? null, entryId: run.entry })), total: matching.length, nextOffset: next < matching.length ? next : null });
    }
    const run = byId.get(decodeURIComponent(parts[4] ?? "")), what = parts[5];
    if (run === undefined || run.unreadable === true) return send({ error: { code: "not_found", message: "no" } }, run === undefined ? 404 : 500);
    reads.set(`${run.id}/${what}`, (reads.get(`${run.id}/${what}`) ?? 0) + 1);
    inFlight++; peak = Math.max(peak, inFlight);
    setImmediate(() => setImmediate(() => {
      inFlight--;
      if (what === "trace-tree") {
        return send({ runId: run.id, status: run.status, tokens: { total: run.tokens ?? 0 }, cost: { usd: run.usd ?? null }, wallMs: run.wallMs ?? 0,
          nodes: [...(run.tools ?? []).map((name) => ({ kind: "tool", call: { toolName: name } })), ...(run.models ?? []).map((name) => ({ kind: "model", call: { model: name } })),
            ...(run.error === undefined ? [] : [{ kind: "step", error: run.error }])] });
      }
      if (what === "feedback") return send({ protocol: "x", feedback: run.feedback ?? [], nextCursor: null });
      return send({}, 404);
    }));
  });
  servers.push(server);
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); }); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const search = async (...args: string[]) => {
    let out = "", err = "";
    const code = await runsCommand(["search", ...args, "--server", url, "--token-file", tokenFile], { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } });
    return { code, out, err };
  };
  return { search, seen, reads, peak: () => peak, url, tokenFile, dir };
}
const lists = (seen: string[]) => seen.filter((path) => path.startsWith("/studio/v1/runs?"));
const sample: FakeRun[] = [
  { id: "run-a", status: "failed", entry: "billing-agent", thread: "th-1", tokens: 5000, usd: 0.5, wallMs: 9000, tools: ["search_web"], models: ["model-x"], error: "Upstream Timeout" },
  { id: "run-b", status: "succeeded", entry: "billing-agent", tokens: 100, usd: 0.01, wallMs: 800, tools: [], models: ["model-x"] },
  { id: "run-c", status: "cancelled", entry: "support-bot", tokens: 300, usd: 0.02, wallMs: 3000, tools: ["search_web"], models: ["model-y"], feedback: [{ key: "quality", score: 0.9, value: "good" }] }
];

describe("omega runs search against a Studio server", () => {
  it("pushes status and feedback terms to the list query and judges the rest on the client", async () => {
    const f = await fixture(sample);
    const result = await f.search("(status:failed OR status:cancelled) feedback:quality=good entry:support-*", "--ids");
    expect(result.code).toBe(0); expect(result.out).toBe("run-c\n");
    const [list] = lists(f.seen), params = new URL(list!, "http://x").searchParams;
    expect(params.get("status")).toBe("failed,cancelled"); expect(params.get("feedbackKey")).toBe("quality"); expect(params.get("feedbackValue")).toBe("good");
    expect([...f.reads.keys()]).toEqual([]);
  });
  it("does not push a negated or OR-ed term that would drop runs the query keeps", async () => {
    const f = await fixture(sample);
    const result = await f.search("-status:failed", "--ids");
    expect(result.out).toBe("run-b\nrun-c\n"); expect(new URL(lists(f.seen)[0]!, "http://x").searchParams.has("status")).toBe(false);
  });
  it("reads each run's detail only when a term needs it, once per run, with bounded concurrency", async () => {
    const many: FakeRun[] = Array.from({ length: 30 }, (_, i) => ({ id: `run-${i}`, status: "failed", entry: "e", tokens: i, tools: i % 2 ? ["t"] : [] }));
    const f = await fixture(many);
    const listOnly = await f.search("status:failed", "--ids");
    expect(listOnly.code).toBe(0); expect(f.reads.size).toBe(0);
    const detail = await f.search("tool:t tokens>10", "--ids", "--concurrency", "3", "--limit", "1000");
    expect(detail.code).toBe(0);
    expect([...f.reads.values()].every((count) => count === 1)).toBe(true);
    expect(f.reads.size).toBe(30); expect(f.peak()).toBeLessThanOrEqual(3); expect(f.peak()).toBeGreaterThan(1);
    expect(detail.out.split("\n").filter(Boolean).length).toBe(10);
  });
  it("skips the detail read for a run the list terms already exclude", async () => {
    const f = await fixture(sample);
    await f.search("entry:support-bot tokens>1", "--ids");
    expect([...f.reads.keys()]).toEqual(["run-c/trace-tree"]);
  });
  it("matches tool, model, error text, cost, tokens and duration from the trace tree", async () => {
    const f = await fixture(sample);
    expect((await f.search('tool:search_web error:"upstream timeout" cost>0.1 tokens>=5000 duration>5s model:model-x', "--ids")).out).toBe("run-a\n");
    expect((await f.search("score(quality)>=0.8", "--ids")).out).toBe("run-c\n");
  });
  it("reports truncation at --max-scan and never implies completeness", async () => {
    const many: FakeRun[] = Array.from({ length: 12 }, (_, i) => ({ id: `run-${i}`, status: "failed", entry: "e" }));
    const f = await fixture(many, 5);
    const result = await f.search("status:failed", "--max-scan", "7", "--json");
    const body = JSON.parse(result.out) as { scanned: number; truncated: boolean; matched: number; stoppedBy: string };
    expect(body.scanned).toBe(7); expect(body.truncated).toBe(true); expect(body.matched).toBe(7); expect(body.stoppedBy).toBe("max-scan");
    const table = await f.search("status:failed", "--max-scan", "7");
    expect(table.out).toContain("7 matches of 7 scanned"); expect(table.out).toContain("--max-scan 7"); expect(table.out).toContain("older runs were not searched");
    const full = await f.search("status:failed", "--limit", "1000");
    expect(full.out).toContain("12 matches of 12 scanned"); expect(full.out).toContain("Every run the server listed was searched");
  });
  it("counts a run once when newer runs shift the list between pages", async () => {
    const many: FakeRun[] = Array.from({ length: 6 }, (_, i) => ({ id: `run-${i}`, status: "failed", entry: "e" }));
    const f = await fixture(many, 3, (calls) => { if (calls === 1) many.unshift({ id: "run-new", status: "failed", entry: "e" }); });
    const body = JSON.parse((await f.search("status:failed", "--json", "--limit", "1000")).out) as { runs: { id: string }[]; scanned: number };
    const ids = body.runs.map((run) => run.id);
    expect(new Set(ids).size).toBe(ids.length); expect(ids.length).toBe(6); expect(body.scanned).toBe(6);
  });
  it("names an unreadable run once on stderr and does not match it", async () => {
    const f = await fixture([{ ...sample[0]!, unreadable: true }, sample[2]!]);
    const result = await f.search("tool:search_web", "--ids");
    expect(result.out).toBe("run-c\n"); expect(regExpTest(/run-a/, result.err)).toBe(true); expect(regExpTest(/run-a[\s\S]*run-a/, result.err)).toBe(false);
    expect(result.err).toContain("could not be read");
  });
  it("says the result is incomplete, sets complete false and exits 3 when runs could not be read and none matched", async () => {
    const f = await fixture([{ ...sample[0]!, unreadable: true }, { ...sample[2]!, unreadable: true }, sample[1]!]);
    const table = await f.search("tool:search_web");
    expect(table.code).toBe(3);
    expect(table.out).toContain("0 matches of 3 scanned"); expect(table.out).toContain("2 runs could not be read; the result may be missing matches");
    expect(table.out).not.toContain("Every run the server listed was searched");
    const json = await f.search("tool:search_web", "--json");
    const body: unknown = JSON.parse(json.out);
    expect(json.code).toBe(3); expect(ownField(body, "complete")).toBe(false); expect(ownField(body, "unreadable")).toBe(2); expect(ownField(body, "matched")).toBe(0);
    const ids = await f.search("tool:search_web", "--ids");
    expect(ids.code).toBe(3); expect(ids.out).toBe(""); expect(ids.err).toContain("2 runs could not be read; the result may be missing matches");
    const csv = await f.search("tool:search_web", "--csv");
    expect(csv.code).toBe(3); expect(csv.err).toContain("2 runs could not be read; the result may be missing matches"); expect(csv.err).not.toContain("Every run the server listed was searched");
    const clean: unknown = JSON.parse((await f.search("status:succeeded", "--json")).out);
    expect(ownField(clean, "complete")).toBe(true); expect(ownField(clean, "unreadable")).toBe(0);
    const partial = await (await fixture([{ ...sample[0]!, unreadable: true }, sample[2]!])).search("tool:search_web");
    expect(partial.code).toBe(0); expect(partial.out).toContain("1 run could not be read; the result may be missing matches");
    expect(partial.out).not.toContain("Every run the server listed was searched");
  });
  it("exits 3 when --max-scan stopped a scan that found nothing, and names the scanned count", async () => {
    const many: FakeRun[] = Array.from({ length: 12 }, (_, i) => ({ id: `run-${i}`, status: "failed", entry: "e" }));
    const f = await fixture(many, 5);
    const table = await f.search("entry:nothing", "--max-scan", "7");
    expect(table.code).toBe(3);
    expect(table.out).toContain("0 matches of 7 scanned"); expect(table.out).toContain("--max-scan 7 after searching 7 runs"); expect(table.out).toContain("older runs were not searched");
    expect(table.out).not.toContain("offsets"); expect(table.out).not.toContain("Every run the server listed was searched");
    const ids = await f.search("entry:nothing", "--max-scan", "7", "--ids");
    expect(ids.code).toBe(3); expect(ids.out).toBe(""); expect(ids.err).toContain("--max-scan 7");
    const json = await f.search("entry:nothing", "--max-scan", "7", "--json");
    const body: unknown = JSON.parse(json.out);
    expect(json.code).toBe(3); expect(ownField(body, "complete")).toBe(false); expect(ownField(body, "stoppedBy")).toBe("max-scan");
    const full = await f.search("entry:nothing");
    expect(full.code).toBe(1); expect(full.out).toContain("Every run the server listed was searched");
  });
  it("masks a secret-shaped value echoed back in an unknown option", async () => {
    const f = await fixture(sample);
    const secret = "SYNTHETICtest0000secret0000TEST";
    const result = await f.search("status:failed", `--api-key=${secret}`);
    expect(result.code).toBe(2); expect(result.err).toContain("Unknown option"); expect(result.err.includes(secret)).toBe(false);
    expect(result.out).toBe(""); expect(f.seen).toEqual([]);
  });
  it("--explain prints the plan and reads no run", async () => {
    const f = await fixture(sample);
    const result = await f.search("status:failed tool:x entry:a*", "--explain");
    expect(result.code).toBe(0); expect(f.seen).toEqual([]);
    expect(result.out).toContain("server filters: status=failed"); expect(result.out).toContain("entry:a*"); expect(result.out).toContain("trace-tree");
  });
  it("prints --json, --csv and a table, with CSV quoting and an injection guard", async () => {
    const f = await fixture([{ id: "run-a", status: "failed", entry: "=cmd|calc", tokens: 5, tools: ["t"], error: "bad, \"quoted\"\nsecond line" }]);
    const json = JSON.parse((await f.search("status:failed tool:t", "--json")).out) as { query: string; serverFilters: string[]; clientFilters: string[]; scanned: number; matched: number; truncated: boolean; runs: { id: string }[] };
    expect(json.query).toBe("status:failed tool:t"); expect(json.serverFilters).toEqual(["status=failed"]); expect(json.clientFilters).toEqual(["tool:t"]);
    expect(json.scanned).toBe(1); expect(json.matched).toBe(1); expect(json.truncated).toBe(false); expect(json.runs[0]!.id).toBe("run-a");
    const csv = (await f.search("status:failed tool:t", "--csv")).out;
    expect(csv.split("\r\n")[0]).toBe("id,entry,thread,status,created,updated,duration_ms,tokens,cost_usd,error");
    expect(csv).toContain("'=cmd|calc"); expect(csv).not.toContain(",=cmd"); expect(csv).toContain('"bad, ""quoted""');
    const table = (await f.search("status:failed tool:t")).out;
    expect(table.split("\n")[0]).toContain("ID"); expect(table).toContain("1 matches of 1 scanned (server filters: status=failed; client filters: tool:t)");
    expect(table).not.toContain("second line");
  });
  it("exits 1 when nothing matches and 3 when the server is unreadable", async () => {
    const f = await fixture(sample);
    expect((await f.search("entry:nothing-like-this", "--ids")).code).toBe(1);
    const dead = await runsCommand(["search", "status:failed", "--server", "http://127.0.0.1:1", "--token-file", f.tokenFile], { stdout: () => undefined, stderr: () => undefined });
    expect(dead).toBe(3);
  });
  it("never prints the bearer or a secret-shaped value from the server", async () => {
    const f = await fixture([{ id: "run-a", status: "failed", entry: "e", tools: ["t"], error: `leaked ${token} and ${encodeURIComponent(token)}` }]);
    for (const flag of ["--json", "--csv", ""]) {
      const result = await f.search("tool:t", ...(flag ? [flag] : []));
      expect(result.out.includes(token)).toBe(false); expect(result.err.includes(token)).toBe(false);
    }
  });
  it("answers usage and parse errors with exit 2 before any request", async () => {
    const f = await fixture(sample);
    const bad = [["stauts:failed"], [], ["status:failed", "extra"], ["status:failed", "--limit", "0"], ["status:failed", "--limit", "1001"], ["status:failed", "--max-scan", "50001"],
      ["status:failed", "--concurrency", "17"], ["status:failed", "--json", "--csv"], ["status:failed", "--nope"], ["status:failed", "--limit"], ["(status:failed"]];
    for (const args of bad) { const result = await f.search(...args); expect(result.code).toBe(2); expect(result.out).toBe(""); }
    expect(f.seen).toEqual([]);
    const typo = await f.search("stauts:failed");
    expect(typo.err).toContain("Unknown field 'stauts' at column 1; did you mean 'status'?");
  });
  it("keeps the local run-store search when no connection is given", async () => {
    const f = await fixture(sample);
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const out: string[] = [];
    const code = await runsCommand(["search", "status:failed", "--run-store", join(f.dir, "absent.json")], { stdout: (t) => out.push(t), stderr: () => undefined });
    expect(typeof code).toBe("number"); expect(f.seen).toEqual([]);
  });
  it("hints once on stderr when a local search query looks like a server query, and sends no request", async () => {
    const f = await fixture(sample);
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const store = join(f.dir, "runs.json"); await writeFile(store, "[]");
    const local = async (...args: string[]) => {
      let out = "", err = "";
      const code = await runsCommand(["search", ...args], { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } });
      return { code, out, err };
    };
    const direct = async (...args: string[]) => {
      let out = "";
      const code = await runsSearchCommand(args, { stdout: (t) => { out += t; } });
      return { code, out };
    };
    const hint = "This looks like a server query; add --remote (or --server/--token-file) to search a Studio server.\n";
    for (const query of ["status:failed since:7d", "(status:failed OR status:cancelled) -entry:x", "cost>0.5", "\"timeout\" tool:search_web"]) {
      const result = await local(query, "--run-store", store, "--limit", "5");
      expect(result.err).toBe(hint);
      const plain = await direct(query, "--run-store", store, "--limit", "5");
      expect(result.code).toBe(plain.code); expect(result.out).toBe(plain.out);
    }
    for (const query of ["billing timeout", "\"upstream timeout\"", "status", "failed runs since:yesterday"]) {
      const result = await local(query, "--run-store", store);
      expect(result.err).toBe("");
      const plain = await direct(query, "--run-store", store);
      expect(result.code).toBe(plain.code); expect(result.out).toBe(plain.out);
    }
    expect((await local("status:failed", "--help")).err).toBe("");
    expect(f.seen).toEqual([]);
  });
});
