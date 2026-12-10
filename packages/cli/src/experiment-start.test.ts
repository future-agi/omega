import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimentCommand } from "./experiment-command.js";
import { ownField } from "./own-fields.js";
import { OPTION_SOURCES, sourcesOf } from "./help-option-sources.js";

const protocol = "studio-experiments/1";
const now = "2026-11-19T00:00:00Z";
const summary = (status: string, done = 0) => ({ protocol, id: "exp-1", name: "examples", dataset: "examples", entryId: "check", preset: null,
  status, total: 2, done, scored: done, passed: done, score: done ? 1 : null, createdAt: now, updatedAt: now, endedAt: done ? now : null, problem: null });
const detail = (status: string, done = 0) => ({ ...summary(status, done), evaluators: [],
  results: [{ index: 0, rowId: "case-1", status: done ? "scored" : "pending", runId: done ? "run-1" : null, runStatus: null, score: done ? 1 : null,
    passed: done ? true : null, judges: [], error: null }] });

const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Seen { method: string; url: string; authorization: string | undefined; body: string; key: string | undefined }
const LIST_URL = "/studio/v1/experiments?dataset=examples&entry=check";
/**
 * `polls` is the status each list poll answers in turn (the last repeats); `post` overrides the POST answer; `hold` makes
 * a poll never answer; `bigDetail` makes the experiment's detail exceed 1 MiB (its list summary stays small).
 */
async function fixture(options: { polls?: string[]; post?: { status: number; raw: string }; hold?: boolean; bigDetail?: boolean; holdPost?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "omega-experiment-start-")); directories.push(dir);
  const token = randomBytes(32).toString("base64url"), tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: Seen[] = [];
  let polled = 0, status = "running";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
      seen.push({ method, url, authorization: ownField(req.headers, "authorization"), body: Buffer.concat(chunks).toString("utf8"), key: [ownField(req.headers, "idempotency-key") ?? []].flat()[0] });
      res.setHeader("content-type", "application/json");
      if (method === "POST") {
        if (options.holdPost) return;
        const post = options.post ?? { status: 202, raw: JSON.stringify(detail("running")) };
        res.writeHead(post.status); res.end(post.raw); return;
      }
      const polls = options.polls ?? ["completed"];
      if (url === LIST_URL) {
        if (options.hold) return;
        status = polls[Math.min(polled++, polls.length - 1)]!;
        res.writeHead(200); res.end(JSON.stringify({ protocol, experiments: [summary(status, status === "running" ? 0 : 2)] })); return;
      }
      const full = detail(status, status === "running" ? 0 : 2);
      if (options.bigDetail) full.results[0]!.error = "x".repeat(1048577) as never;
      res.writeHead(200); res.end(JSON.stringify(full));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const start = async (args: readonly string[], pollIntervalMs = 5) => {
    let text = "", error = "";
    const io = { pollIntervalMs, stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { error += String(chunk); return true; } } };
    const code = await experimentCommand(["start", ...args], io);
    return { code, text, error };
  };
  const base = ["--dataset", "examples", "--workflow", "check"];
  const run = (...args: string[]) => start([...base, ...args, "--server", url, "--token-file", tokenFile]);
  return { token, tokenFile, url, seen, start, run, base };
}
const posts = (seen: Seen[]) => seen.filter((entry) => entry.method === "POST");

describe("omega experiment start", () => {
  it("sends one POST with dataset and entry and prints the id and status", async () => {
    const f = await fixture();
    const answer = await f.run();
    expect(answer.code).toBe(0);
    expect(answer.text).toContain("exp-1"); expect(answer.text).toContain("running");
    expect(posts(f.seen)).toHaveLength(1); expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", url: "/studio/v1/experiments", authorization: `Bearer ${f.token}` });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ dataset: "examples", entry: "check" });
  });
  it("sends preset, evaluator refs and name as flags", async () => {
    const f = await fixture();
    expect((await f.run("--preset", "precise@2", "--evaluator", "quality", "--evaluator", "tone@3", "--name", "  Nightly  ")).code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ dataset: "examples", entry: "check", preset: { id: "precise", version: 2 },
      evaluators: [{ ref: "quality" }, { ref: "tone@3" }], name: "Nightly" });
  });
  it("sends preset null for --no-preset", async () => {
    const f = await fixture();
    expect((await f.run("--no-preset")).code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ dataset: "examples", entry: "check", preset: null });
  });
  it("prints the created experiment as one JSON line with --json", async () => {
    const f = await fixture();
    const answer = await f.run("--json");
    expect(answer.code).toBe(0); expect(JSON.parse(answer.text)).toMatchObject({ id: "exp-1", status: "running" });
    expect(answer.text.trim().split("\n")).toHaveLength(1);
  });
  it.each([
    ["no dataset", ["--workflow", "check"]],
    ["no workflow", ["--dataset", "examples"]],
    ["bad dataset name", ["--dataset", "../x", "--workflow", "check"]],
    ["empty workflow", ["--dataset", "examples", "--workflow", ""]],
    ["unknown option", ["--dataset", "examples", "--workflow", "check", "--bogus", "1"]],
    ["repeated dataset", ["--dataset", "examples", "--dataset", "other", "--workflow", "check"]],
    ["positional", ["extra", "--dataset", "examples", "--workflow", "check"]],
    ["preset with --no-preset", ["--dataset", "examples", "--workflow", "check", "--preset", "p", "--no-preset"]],
    ["bad preset version", ["--dataset", "examples", "--workflow", "check", "--preset", "p@0"]],
    ["bad evaluator name", ["--dataset", "examples", "--workflow", "check", "--evaluator", "Bad_Name"]],
    ["bad evaluator version", ["--dataset", "examples", "--workflow", "check", "--evaluator", "q@x"]],
    ["blank name", ["--dataset", "examples", "--workflow", "check", "--name", "   "]],
    ["long name", ["--dataset", "examples", "--workflow", "check", "--name", "n".repeat(121)]],
    ["21 evaluators", ["--dataset", "examples", "--workflow", "check", ...Array.from({ length: 21 }, (_, i) => ["--evaluator", `e${i}`]).flat()]],
    ["bad timeout", ["--dataset", "examples", "--workflow", "check", "--wait", "--timeout", "0"]],
  ])("exits 2 before any request or token read: %s", async (_label, args) => {
    const f = await fixture();
    const answer = await f.start([...args, "--server", f.url, "--token-file", join(f.tokenFile, "missing")]);
    expect(answer.code).toBe(2); expect(f.seen).toHaveLength(0);
    expect(answer.error).not.toContain("could not be read");
  });
  it("does not send the bearer to an insecure server URL", async () => {
    const f = await fixture();
    const answer = await f.start([...f.base, "--server", "http://example.com", "--token-file", f.tokenFile]);
    expect(answer.code).toBe(2); expect(f.seen).toHaveLength(0);
  });
  it("never retries a failed POST and does not echo the body", async () => {
    const f = await fixture({ post: { status: 500, raw: JSON.stringify({ error: { message: "secret-detail" } }) } });
    const answer = await f.run();
    expect(answer.code).toBe(1); expect(posts(f.seen)).toHaveLength(1);
    expect(answer.error).toContain("HTTP 500"); expect(answer.text + answer.error).not.toContain("secret-detail");
  });
  it("says the experiment may have started on a network error and never retries", async () => {
    const f = await fixture();
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(`authorization: Bearer ${f.token}`));
    const answer = await f.run();
    expect(answer.code).toBe(1); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(answer.error).toContain("may have started"); expect(answer.error).toContain("omega experiment list");
    expect(answer.text + answer.error).not.toContain(f.token);
  });
  it.each([
    ["not json", "not json"],
    ["wrong protocol", JSON.stringify({ ...detail("running"), protocol: "other" })],
    ["bad id", JSON.stringify({ ...detail("running"), id: "../x" })],
    ["bad status", JSON.stringify({ ...detail("running"), status: "weird" })],
    ["non-finite number", JSON.stringify(detail("running")).replace('"total":2', '"total":1e400')],
    ["oversized", " ".repeat(1048577)],
  ])("refuses an invalid response (%s) with exit 1", async (_label, raw) => {
    const f = await fixture({ post: { status: 202, raw } });
    const answer = await f.run();
    expect(answer.code).toBe(1); expect(answer.error).toContain("invalid response"); expect(posts(f.seen)).toHaveLength(1);
  });
  it.each([[[]], [["--json"]]])("masks a started id that is the bearer on the printed result %j", async (extra) => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ...detail("running"), id: f.token, name: `echo ${f.token}` }), { status: 202 }));
    const answer = await f.run(...extra);
    expect(answer.code).toBe(0); expect(answer.text).toContain("[redacted]"); expect(answer.text + answer.error).not.toContain(f.token);
  });
  it("masks the started id when the wait fails and the catch path prints it", async () => {
    const f = await fixture();
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (++calls === 1) return new Response(JSON.stringify({ ...detail("running"), id: f.token }), { status: 202 });
      throw new Error("boom");
    });
    const answer = await f.run("--wait");
    expect(answer.code).toBe(1); expect(calls).toBe(2); expect(answer.text + answer.error).not.toContain(f.token);
    expect(answer.error).toContain("[redacted]");
  });
  it("masks the started id when a wait answer is invalid", async () => {
    const f = await fixture();
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ++calls === 1
      ? new Response(JSON.stringify({ ...detail("running"), id: f.token }), { status: 202 }) : new Response("not json", { status: 200 }));
    const answer = await f.run("--wait");
    expect(answer.code).toBe(1); expect(answer.text + answer.error).not.toContain(f.token);
  });

  describe("--wait", () => {
    it("polls until completed, then prints the experiment get summary and exits 0", async () => {
      const f = await fixture({ polls: ["running", "running", "completed"] });
      const answer = await f.run("--wait");
      expect(answer.code).toBe(0);
      expect(f.seen.map((entry) => entry.method)).toEqual(["POST", "GET", "GET", "GET", "GET"]);
      expect(f.seen.slice(1).map((entry) => entry.url)).toEqual([LIST_URL, LIST_URL, LIST_URL, "/studio/v1/experiments/exp-1"]);
      expect(answer.text).toContain("CASE  STATUS  SCORE  PASSED  RUN  ERROR"); expect(answer.text).toContain("case-1");
      expect(answer.text).toContain("done: 2/2");
    });
    it("prints the final experiment as JSON with --json", async () => {
      const f = await fixture({ polls: ["running", "completed"] });
      const answer = await f.run("--wait", "--json");
      expect(answer.code).toBe(0);
      expect(JSON.parse(answer.text.trim())).toMatchObject({ id: "exp-1", status: "completed" });
    });
    it("exits 1 when the experiment ends interrupted", async () => {
      const f = await fixture({ polls: ["interrupted"] });
      const answer = await f.run("--wait");
      expect(answer.code).toBe(1); expect(answer.text).toContain("interrupted");
    });
    it("exits 1 on timeout and prints the id to re-check", async () => {
      const f = await fixture({ polls: ["running"] });
      const answer = await f.start([...f.base, "--wait", "--timeout", "0.05", "--server", f.url, "--token-file", f.tokenFile], 10);
      expect(answer.code).toBe(1); expect(answer.error).toContain("exp-1"); expect(answer.error).toContain("omega experiment get exp-1");
      expect(answer.error).toContain("still running after"); expect(answer.error).not.toContain("failed or timed out");
      expect(posts(f.seen)).toHaveLength(1);
    });
    it("uses --timeout as the wait limit, not as a ceiling on the POST", async () => {
      const f = await fixture({ polls: ["completed"] });
      expect((await f.run("--wait", "--timeout", "5")).code).toBe(0);
    });
    it("stops waiting on a poll failure without retrying and names the experiment", async () => {
      const f = await fixture({ polls: ["running"] });
      const real = globalThis.fetch;
      let calls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => (++calls === 1 ? real(input, init) : Promise.reject(new Error("boom"))));
      const answer = await f.run("--wait");
      expect(answer.code).toBe(1); expect(calls).toBe(2); expect(answer.error).toContain("exp-1");
    });
    it("rejects a poll answer that does not hold this experiment", async () => {
      const f = await fixture();
      const real = globalThis.fetch;
      let calls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => (++calls === 1 ? real(input, init)
        : new Response(JSON.stringify({ protocol, experiments: [{ ...summary("completed", 2), id: "other" }] }), { status: 200 })));
      const answer = await f.run("--wait");
      expect(answer.code).toBe(1); expect(answer.error).toContain("exp-1");
    });
  });

  describe("Idempotency-Key", () => {
    it("sends a fresh UUID key on the POST, different on each invocation", async () => {
      const f = await fixture();
      expect((await f.run()).code).toBe(0); expect((await f.run()).code).toBe(0);
      const [a, b] = posts(f.seen).map((entry) => entry.key);
      expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/); expect(b).toMatch(/^[0-9a-f-]{36}$/); expect(a).not.toBe(b);
    });
    it("sends --idempotency-key as given", async () => {
      const f = await fixture();
      expect((await f.run("--idempotency-key", "nightly-2026-11-19")).code).toBe(0);
      expect(posts(f.seen)[0]!.key).toBe("nightly-2026-11-19");
    });
    it.each([
      ["with a space", "a b"],
      ["with non-ASCII", "caf\u00e9"],
      ["256 characters", "k".repeat(256)],
      ["a reserved batch key", `batch-${"a".repeat(64)}-0`],
      ["a reserved serve key", "p.v1.abc"],
    ])("exits 2 before any request for an --idempotency-key %s", async (_label, key) => {
      const f = await fixture();
      const answer = await f.start([...f.base, "--idempotency-key", key, "--server", f.url, "--token-file", join(f.tokenFile, "missing")]);
      expect(answer.code).toBe(2); expect(f.seen).toHaveLength(0); expect(answer.error).not.toContain("could not be read");
    });
    it("prints the key and the exact repeat command on a network error, and never retries", async () => {
      const f = await fixture();
      const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
      const answer = await f.run("--name", "Night run");
      expect(answer.code).toBe(1); expect(fetcher).toHaveBeenCalledTimes(1);
      const key = (fetcher.mock.calls[0]![1]!.headers as Record<string, string>)["idempotency-key"]!;
      expect(key).toMatch(/^[0-9a-f-]{36}$/);
      expect(answer.error).toContain(`omega experiment start --dataset examples --workflow check --name 'Night run' --server ${f.url} --token-file ${f.tokenFile} --idempotency-key ${key}`);
    });
    it("prints the given key once in the repeat command on a POST timeout", async () => {
      const f = await fixture({ holdPost: true });
      const answer = await f.start([...f.base, "--idempotency-key", "my-key", "--timeout", "0.1", "--server", f.url, "--token-file", f.tokenFile]);
      expect(answer.code).toBe(1); expect(answer.error).toContain("failed or timed out");
      expect(answer.error).toContain("--idempotency-key my-key"); expect(answer.error.match(/--idempotency-key/g)).toHaveLength(1);
    });
    it.each([
      [409, "idempotency_in_flight", "still starting"],
      [422, "idempotency_conflict", "different request"],
    ])("explains %i %s with a next step, without echoing the message", async (status, code, words) => {
      const f = await fixture({ post: { status, raw: JSON.stringify({ error: { code, message: "secret-detail" } }) } });
      const answer = await f.run("--idempotency-key", "k1");
      expect(answer.code).toBe(1); expect(posts(f.seen)).toHaveLength(1);
      expect(answer.error).toContain(code); expect(answer.error).toContain(words); expect(answer.error).toContain("--idempotency-key");
      expect(answer.text + answer.error).not.toContain("secret-detail");
    });
  });

  it("shows the contract's error.code on a POST error, never the message", async () => {
    const f = await fixture({ post: { status: 422, raw: JSON.stringify({ error: { code: "dataset_not_found", message: "secret-detail" } }) } });
    const answer = await f.run();
    expect(answer.code).toBe(1); expect(answer.error).toContain("dataset_not_found"); expect(answer.error).toContain("HTTP 422");
    expect(answer.text + answer.error).not.toContain("secret-detail");
  });
  it("ignores an error code that is not a plain code word", async () => {
    const f = await fixture({ post: { status: 422, raw: JSON.stringify({ error: { code: "Bearer abc def!", message: "x" } }) } });
    const answer = await f.run();
    expect(answer.code).toBe(1); expect(answer.error).toContain("HTTP 422"); expect(answer.error).not.toContain("Bearer abc");
  });
  it.each([["negative", -1], ["fractional", 1.5], ["a string", "2"], ["missing", undefined]])("refuses a start answer whose total is %s", async (_label, total) => {
    const f = await fixture({ post: { status: 202, raw: JSON.stringify({ ...detail("running"), total }) } });
    const answer = await f.run();
    expect(answer.code).toBe(1); expect(answer.error).toContain("invalid response");
  });
  it("exits 2 before any request for an evaluator version beyond a safe integer", async () => {
    const f = await fixture();
    const answer = await f.start([...f.base, "--evaluator", "quality@99999999999999999999", "--server", f.url, "--token-file", f.tokenFile]);
    expect(answer.code).toBe(2); expect(f.seen).toHaveLength(0);
  });

  describe("--wait reads", () => {
    it("polls the bounded list read and fetches the detail once at the end", async () => {
      const f = await fixture({ polls: ["running", "completed"] });
      expect((await f.run("--wait")).code).toBe(0);
      expect(f.seen.filter((entry) => entry.url === "/studio/v1/experiments/exp-1")).toHaveLength(1);
      expect(f.seen.filter((entry) => entry.url === LIST_URL)).toHaveLength(2);
    });
    it("completes for an experiment whose detail is over the 1 MiB cap, printing the summary and the get guidance", async () => {
      const f = await fixture({ polls: ["running", "completed"], bigDetail: true });
      const answer = await f.run("--wait");
      expect(answer.code).toBe(0);
      expect(answer.text).toContain("exp-1"); expect(answer.text).toContain("completed"); expect(answer.text).toContain("done: 2/2");
      expect(answer.text).toContain("omega experiment get exp-1 --json");
    });
    it("prints the full detail with --json when it is over the 1 MiB text cap, with no get guidance", async () => {
      const f = await fixture({ polls: ["completed"], bigDetail: true });
      const answer = await f.run("--wait", "--json");
      expect(answer.code).toBe(0);
      const printed = JSON.parse(answer.text.trim()) as { id: string; status: string; results: unknown[] };
      expect(printed).toMatchObject({ id: "exp-1", status: "completed" }); expect(printed.results).toHaveLength(1);
      expect(answer.error).not.toContain("omega experiment get");
    });
    it("the get command the over-cap guidance prints reads the full results", async () => {
      const f = await fixture({ polls: ["completed"], bigDetail: true });
      const waited = await f.run("--wait");
      expect(waited.text).toContain("omega experiment get exp-1 --json");
      let text = "", error = "";
      const io = { stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } },
        stderr: { write: (chunk: string | Uint8Array) => { error += String(chunk); return true; } } };
      expect(await experimentCommand(["get", "exp-1", "--json", "--server", f.url, "--token-file", f.tokenFile], io)).toBe(0);
      expect(error).toBe("");
      expect((JSON.parse(text.trim()) as { results: Array<{ error: string }> }).results[0]!.error).toHaveLength(1048577);
    });
    it("never overruns --timeout by a whole request when a poll hangs", async () => {
      const f = await fixture({ polls: ["running"], hold: true });
      const began = performance.now();
      const answer = await f.start([...f.base, "--wait", "--timeout", "0.4", "--server", f.url, "--token-file", f.tokenFile], 10);
      expect(performance.now() - began).toBeLessThan(3000);
      expect(answer.code).toBe(1); expect(answer.error).toContain("omega experiment get exp-1");
    });
    it("Ctrl-C aborts an in-flight poll and exits 130", async () => {
      const f = await fixture({ polls: ["running"], hold: true });
      let interrupt: (() => void) | undefined;
      const once = process.once.bind(process);
      vi.spyOn(process, "once").mockImplementation(((event: string, handler: () => void) => {
        if (event === "SIGINT") { interrupt = handler; return process; }
        return once(event as never, handler as never);
      }) as never);
      const running = f.run("--wait");
      for (let i = 0; i < 200 && !f.seen.some((entry) => entry.url === LIST_URL); i++) await new Promise((r) => setTimeout(r, 10));
      expect(f.seen.some((entry) => entry.url === LIST_URL)).toBe(true);
      interrupt!();
      const answer = await running;
      expect(answer.code).toBe(130); expect(answer.error).toContain("keeps running"); expect(answer.error).toContain("omega experiment get exp-1");
    });
    it("polls every 2000 ms by default", async () => {
      const f = await fixture({ polls: ["completed"] });
      const delays: number[] = [], real = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
        delays.push(ms ?? 0); return real(fn, ms === 2000 ? 1 : ms, ...rest);
      }) as never);
      const answer = await experimentCommand(["start", ...f.base, "--wait", "--server", f.url, "--token-file", f.tokenFile],
        { stdout: { write: () => true }, stderr: { write: () => true } });
      expect(answer).toBe(0); expect(delays).toContain(2000);
    });
  });

  it("files --wait as authored and --dataset as written by omega datasets, with the new key option and exit 130 in the help", async () => {
    const wait = sourcesOf("experiment", "--wait"), dataset = sourcesOf("experiment", "--dataset"), key = sourcesOf("experiment", "--idempotency-key");
    expect(wait).toHaveLength(1); expect(wait[0]!.gate).toBeUndefined(); expect(wait[0]!.authored).toBeDefined();
    expect(dataset).toHaveLength(1); expect(dataset[0]!.writtenBy).toEqual(["datasets"]); expect(dataset[0]!.authored).toBeUndefined();
    expect(key).toHaveLength(1); expect(key[0]!.authored).toContain("Idempotency-Key");
    expect(OPTION_SOURCES.filter((source) => source.options.includes("--idempotency-key") && source.families?.includes("experiment"))).toHaveLength(1);
    let text = "";
    expect(await experimentCommand(["help"], { stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } } })).toBe(0);
    expect(text).toContain("--idempotency-key <key>"); expect(text).toMatch(/Exit codes:[^\n]*130/);
  });

  it("is listed in the experiment help and usage", async () => {
    const f = await fixture();
    let text = "";
    const code = await experimentCommand(["help"], { stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } } });
    expect(code).toBe(0);
    expect(text).toContain("omega experiment start --dataset <name> --workflow <id>");
    expect(text).toContain("--wait");
    expect(f.seen).toHaveLength(0);
  });
});
