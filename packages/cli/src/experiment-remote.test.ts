import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimentCommand } from "./experiment-command.js";
import { experimentRemoteCommand, EXPERIMENT_REMOTE_USAGE } from "./experiment-remote.js";
import { ownField } from "./own-fields.js";

const protocol = "studio-experiments/1";
const summary = { protocol, id: "candidate", name: "Recall", dataset: "examples", entryId: "check", preset: null,
  status: "completed", total: 1, done: 1, scored: 1, passed: 1, score: 1, createdAt: "2026-11-17T00:00:00Z",
  updatedAt: "2026-11-17T00:00:00Z", endedAt: "2026-11-17T00:00:00Z", problem: null };
const result = { index: 0, rowId: "case-1", status: "scored", runId: "run-1", runStatus: "succeeded", score: 1,
  passed: true, judges: [], error: null };
const detail = { ...summary, evaluators: [], results: [result] };
const comparison = { protocol, baselineId: "baseline", candidateId: "candidate", entryId: "check", dataset: "examples",
  baselinePreset: null, candidatePreset: null, status: "improved", verdict: "better", summary: "Score improved",
  improvements: 1, regressions: 0, criticalRegressions: 0, changes: [], generatedAt: summary.createdAt,
  rows: [{ rowId: "case-1", baseline: { runId: "before", score: 0, passed: false },
    candidate: { runId: "after", score: 1, passed: true }, direction: "improved" }] };
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections(); server.close(() => resolve());
  })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
interface Reply { status: number; body: unknown; raw?: string; stall?: boolean }
async function fixture(reply?: Reply) {
  const dir = await mkdtemp(join(tmpdir(), "omega-experiment-wire-")); directories.push(dir);
  const token = randomBytes(32).toString("base64url"), tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const url = ownField(req, "url") ?? "";
    seen.push({ method: ownField(req, "method") ?? "", url, authorization: ownField(req.headers, "authorization") });
    if (reply && ownField(reply, "stall")) return;
    const body = reply ? reply.body : url.includes("/compare?") ? comparison : url.endsWith("/candidate") ? detail : { protocol, experiments: [summary] };
    res.writeHead(reply?.status ?? 200, { "content-type": "application/json", location: "/redirect-target" });
    res.end(reply ? ownField(reply, "raw") ?? JSON.stringify(body) : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: readonly string[], dispatch = false) => {
    let text = "", error = "";
    const io = { stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { error += String(chunk); return true; } } };
    const code = await (dispatch ? experimentCommand(args, io) : experimentRemoteCommand(args, io));
    return { code, text, error };
  };
  const run = (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]);
  return { token, tokenFile, url, seen, invoke, run };
}

describe("remote experiment reads", () => {
  it.each([
    ["list", [], { protocol, experiments: [summary] }, "/studio/v1/experiments"],
    ["get", ["candidate"], detail, "/studio/v1/experiments/candidate"],
    ["compare", ["candidate", "--baseline", "baseline"], comparison, "/studio/v1/experiments/candidate/compare?baseline=baseline"],
  ] as const)("%s sends one authenticated GET and preserves JSON", async (verb, args, body, path) => {
    const f = await fixture(), actual = await f.run(verb, ...args, "--json");
    expect(actual.code).toBe(0); expect(actual.error).toBe("");
    expect(actual.text).toBe(`${JSON.stringify(body)}\n`);
    expect(f.seen).toEqual([{ method: "GET", url: path, authorization: `Bearer ${f.token}` }]);
    expect(actual.text).not.toContain(f.token);
  });
  it("lists the collection even when Array.prototype has an inherited first element", async () => {
    const f = await fixture(), body = { protocol, experiments: [summary] };
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body)));
    const previous = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    let actual: Awaited<ReturnType<typeof f.run>>;
    try {
      Object.defineProperty(Array.prototype, "0", { value: "inherited-experiment", writable: true, configurable: true });
      actual = await f.run("list", "--json");
    } finally {
      if (previous) Object.defineProperty(Array.prototype, "0", previous);
      else Reflect.deleteProperty(Array.prototype, "0");
    }
    expect(actual.code).toBe(0); expect(actual.error).toBe(""); expect(JSON.parse(actual.text)).toEqual(body);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(`${f.url}/studio/v1/experiments`);
  });
  it("dispatches all new verbs through experimentCommand", async () => {
    const f = await fixture();
    for (const args of [["list"], ["get", "candidate"], ["compare", "candidate", "--baseline", "baseline"]]) {
      expect((await f.invoke([...args, "--server", f.url, "--token-file", f.tokenFile], true)).code).toBe(0);
    }
    expect(f.seen).toHaveLength(3);
  });
  it("renders list, cases and paired scores without inventing variant data", async () => {
    const f = await fixture();
    const list = await f.run("list"); expect(list.text).toContain("candidate  Recall  completed  2026-11-17");
    const get = await f.run("get", "candidate");
    expect(get.text).toContain("variant: as written"); expect(get.text).toContain("case-1  scored  1  true  run-1");
    const compare = await f.run("compare", "candidate", "--baseline", "baseline");
    expect(compare.text).toContain("better"); expect(compare.text).toContain("case-1  0  1  false  true  improved");
  });
  it("handles an empty list", async () => {
    const f = await fixture({ status: 200, body: { protocol, experiments: [] } });
    expect((await f.run("list")).text).toBe("(no experiments)\n");
  });
  it("uses env fallback and accepts an existing studio/v1 base", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", `${f.url}/studio/v1/`);
    vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", f.tokenFile);
    expect((await f.invoke(["list"])).code).toBe(0); expect(f.seen[0]?.url).toBe("/studio/v1/experiments");
    vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", "bad"); vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", "missing");
    expect((await f.run("list")).code).toBe(0);
  });
  it("keeps an HTTPS reverse proxy path and the manual redirect setting", async () => {
    const f = await fixture();
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ protocol, experiments: [] })));
    expect((await f.invoke(["list", "--server", "https://example.invalid/prefix", "--token-file", f.tokenFile])).code).toBe(0);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe("https://example.invalid/prefix/studio/v1/experiments");
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "GET", redirect: "manual", signal: expect.any(AbortSignal) });
  });
  it.each([
    [], ["unknown"], ["get"], ["list", "extra"], ["get", "candidate", "extra"], ["compare", "candidate"],
    ["list", "--baseline", "baseline"], ["get", "candidate", "--baseline", "baseline"], ["list", "--unknown"],
    ["list", "--json", "--json"], ["list", "--server"], ["list", "--token-file"], ["list", "--timeout"],
    ["list", "--server", "--json"], ["list", "--timeout", "0"], ["list", "--timeout", "-1"],
    ["list", "--timeout", "NaN"], ["list", "--timeout", "Infinity"], ["list", "--timeout", "2147484"],
    ["get", ".."], ["get", "a/b"], ["get", "a?b"], ["get", "a".repeat(129)],
    ["compare", "candidate", "--baseline", ".."], ["compare", "candidate", "--baseline", ""],
  ])("refuses bad arguments without a request: %j", async (...args) => {
    const f = await fixture(); expect((await f.run(...args)).code).toBe(2); expect(f.seen).toHaveLength(0);
  });
  it.each(["garbage", "http://example.invalid", "ftp://localhost", "http://127.0.0.1.evil.invalid",
    "http://user:pass@localhost", "http://@localhost", "http://localhost?x=1", "http://localhost#fragment"])("refuses URL %s", async (url) => {
    const f = await fixture(); const fetcher = vi.spyOn(globalThis, "fetch");
    expect((await f.invoke(["list", "--server", url, "--token-file", f.tokenFile])).code).toBe(2);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["", "short", "a".repeat(20) + "\ninjected", "a".repeat(20) + "\"", "a".repeat(20) + "=bad"])("refuses malformed bearer %j", async (token) => {
    const f = await fixture(); await writeFile(f.tokenFile, token);
    const actual = await f.run("list"); expect(actual.code).toBe(2); expect(f.seen).toHaveLength(0);
    if (token) expect(actual.error).not.toContain(token);
  });
  it("refuses missing configuration and reports unreadable token without a path", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_EXPERIMENTS_SERVER", ""); vi.stubEnv("OMEGA_EXPERIMENTS_TOKEN_FILE", "");
    expect((await f.invoke(["list"])).code).toBe(2);
    const actual = await f.invoke(["list", "--server", f.url, "--token-file", `${f.tokenFile}-absent`]);
    expect(actual.code).toBe(1); expect(actual.error).not.toContain(f.tokenFile); expect(f.seen).toHaveLength(0);
  });
  it.each([301, 302, 307, 308, 401, 403, 404, 409, 422, 500, 201])("rejects HTTP %i and never follows redirects", async (status) => {
    const f = await fixture({ status, body: { error: { message: "Not available" } } });
    expect((await f.run("list")).code).toBe(1); expect(f.seen).toHaveLength(1);
  });
  it.each([null, {}, { protocol, experiments: [null] }, { protocol, experiments: ["bad"] }, { protocol: "other", experiments: [] }])("rejects malformed list shape %j", async (body) => {
    const f = await fixture({ status: 200, body }); expect((await f.run("list")).code).toBe(1);
  });
  it.each([
    ["get", ["candidate"], { ...detail, id: "other" }],
    ["get", ["candidate"], { ...detail, results: null }],
    ["get", ["candidate"], { ...detail, results: [null] }],
    ["compare", ["candidate", "--baseline", "baseline"], { ...comparison, candidateId: "other" }],
    ["compare", ["candidate", "--baseline", "baseline"], { ...comparison, baselineId: "other" }],
    ["compare", ["candidate", "--baseline", "baseline"], { ...comparison, rows: [null] }],
  ] as const)("rejects malformed %s metadata", async (verb, args, body) => {
    const f = await fixture({ status: 200, body }); expect((await f.run(verb, ...args)).code).toBe(1);
  });
  const marked = (body: unknown, value: string) => JSON.stringify(body).split("12345").join(value);
  it.each([
    ["compare", ["candidate", "--baseline", "baseline"], { ...comparison, rows: [{ ...comparison.rows[0], candidate: { runId: "after", score: 12345, passed: true } }] }],
    ["get", ["candidate"], { ...detail, results: [{ ...result, score: 12345 }] }],
    ["get", ["candidate"], { ...detail, results: [{ ...result, judges: [{ id: "j", score: 12345 }] }] }],
    ["list", [], { protocol, experiments: [{ ...summary, score: 12345 }] }],
  ] as const)("refuses a non-finite number in a %s reply instead of printing null", async (verb, args, body) => {
    for (const value of ["1e400", "-1e400"]) {
      const f = await fixture({ status: 200, body: null, raw: marked(body, value) });
      const answer = await f.run(verb, ...args, "--json");
      expect(answer.code).toBe(1); expect(answer.text).not.toContain("null,");
    }
  });
  it.each(["not json", "{", " ".repeat(1048577)])("rejects invalid or oversized response %#", async (raw) => {
    const f = await fixture({ status: 200, body: null, raw }); expect((await f.run("list")).code).toBe(1);
  });
  it("times out a stalled response", async () => {
    const f = await fixture({ status: 200, body: null, stall: true });
    expect((await f.run("list", "--timeout", "0.01")).code).toBe(1);
  });
  it("masks reflected token keys and values before JSON serialization", async () => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ protocol, experiments: [{ ...summary,
      name: `echo ${f.token}`, [f.token]: f.token, problem: `slash/${f.token}` }] })));
    const actual = await f.run("list", "--json"); expect(actual.code).toBe(0);
    expect(actual.text).not.toContain(f.token); expect(JSON.parse(actual.text)).toMatchObject({ experiments: [{ name: "echo [redacted]", "[redacted]": "[redacted]" }] });
  });
  it("does not expose response bodies or transport errors on failures", async () => {
    const f = await fixture(); const fetcher = vi.spyOn(globalThis, "fetch");
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: `${f.token}\u001b[31m` } }), { status: 401 }));
    fetcher.mockRejectedValueOnce(new Error(`authorization: Bearer ${f.token}`));
    for (let i = 0; i < 2; i++) {
      const actual = await f.run("list"); expect(actual.code).toBe(1); expect(actual.text + actual.error).not.toContain(f.token);
    }
  });
  it("bounds human output, sanitizes terminal controls, and leaves JSON complete", async () => {
    const rows = Array.from({ length: 105 }, (_, index) => ({ ...result, rowId: `case-${index}` }));
    const f = await fixture({ status: 200, body: { ...detail, name: "x".repeat(1000) + "\u001b\n\u2028", results: rows } });
    const human = await f.run("get", "candidate");
    expect(human.code).toBe(0); expect(human.text).not.toContain("\u001b"); expect(human.text).not.toContain("\u2028");
    expect(human.text).toContain("5 more; use --json"); expect(human.text.length).toBeLessThan(20000);
    const json = await f.run("get", "candidate", "--json"); expect(ownField(JSON.parse(json.text), "results")).toHaveLength(105);
  });
  describe("compare counts and --fail-on-regression", () => {
    const row = (rowId: string, direction: string) => ({ rowId, baseline: { runId: null, score: 0, passed: false },
      candidate: { runId: null, score: 1, passed: true }, direction });
    const mixed = { ...comparison, rows: [row("a", "improved"), row("b", "regressed"), row("c", "unchanged"), row("d", "improved"),
      row("e", "changed"), row("f", "changed")] };
    const clean = { ...comparison, rows: [row("a", "improved"), row("b", "unchanged")] };
    const args = ["compare", "candidate", "--baseline", "baseline"];
    it("prints direction counts right after the summary", async () => {
      const f = await fixture({ status: 200, body: mixed }), { text } = await f.run(...args);
      const lines = text.split("\n");
      expect(lines[1]).toBe("Score improved");
      expect(lines[2]).toBe("rows: 2 improved, 1 regressed, 1 unchanged, 2 changed");
    });
    it("counts zero directions and every row, not only the first 100", async () => {
      const many = { ...comparison, rows: Array.from({ length: 105 }, (_, i) => row(`r${i}`, "improved")) };
      const f = await fixture({ status: 200, body: many }), { text } = await f.run(...args);
      expect(text).toContain("rows: 105 improved, 0 regressed, 0 unchanged\n");
    });
    it("exits 1 on a regression only with --fail-on-regression, after printing everything", async () => {
      const f = await fixture({ status: 200, body: mixed });
      const plain = await f.run(...args); expect(plain.code).toBe(0);
      const gated = await f.run(...args, "--fail-on-regression");
      expect(gated.code).toBe(1); expect(gated.text).toBe(plain.text);
      expect(gated.error).toBe("experiment: 1 rows failed the regression gate\n"); expect(plain.error).toBe("");
    });
    it("fails the gate when the candidate crashes on every row the baseline passed", async () => {
      const passedBefore = { runId: "before", score: 1, passed: true };
      const crashed = { ...comparison, rows: [
        { rowId: "a", baseline: passedBefore, candidate: { runId: "after", score: null, passed: null }, direction: "changed" },
        { rowId: "b", baseline: passedBefore, candidate: { runId: null, score: null, passed: null }, direction: "changed" },
        { rowId: "c", baseline: passedBefore, candidate: null, direction: "changed" }] };
      const f = await fixture({ status: 200, body: crashed });
      const plain = await f.run(...args);
      expect(plain.code).toBe(0); expect(plain.error).toBe("");
      expect(plain.text.split("\n")[2]).toBe("rows: 0 improved, 0 regressed, 0 unchanged, 3 changed (3 of them lost a baseline pass)");
      const gated = await f.run(...args, "--fail-on-regression");
      expect(gated.code).toBe(1); expect(gated.text).toBe(plain.text);
      expect(gated.error).toBe("experiment: 3 rows failed the regression gate\n");
      const json = await f.run(...args, "--json", "--fail-on-regression");
      expect(json.code).toBe(1); expect(json.text).toBe(`${JSON.stringify(crashed)}\n`);
      expect(json.error).toBe("experiment: 3 rows failed the regression gate\n");
    });
    it("counts a regressed row that also lost a pass once", async () => {
      const both = { ...comparison, rows: [
        { rowId: "a", baseline: { runId: null, score: 1, passed: true }, candidate: { runId: null, score: 0, passed: false }, direction: "regressed" },
        { rowId: "b", baseline: { runId: null, score: 1, passed: true }, candidate: null, direction: "changed" }] };
      const f = await fixture({ status: 200, body: both }), gated = await f.run(...args, "--fail-on-regression");
      expect(gated.code).toBe(1);
      expect(gated.text.split("\n")[2]).toBe("rows: 0 improved, 1 regressed, 0 unchanged, 1 changed (1 of them lost a baseline pass)");
      expect(gated.error).toBe("experiment: 2 rows failed the regression gate\n");
    });
    it("does not fail the gate for a row unscored on both sides or a failing row with no baseline", async () => {
      const unscored = { runId: null, score: null, passed: null };
      const neutral = [
        { rowId: "a", baseline: unscored, candidate: unscored, direction: "unchanged" },
        { rowId: "b", baseline: null, candidate: { runId: "after", score: 0, passed: false }, direction: "changed" },
        { rowId: "c", baseline: { runId: null, score: 0, passed: false }, candidate: null, direction: "changed" }];
      const lost = { rowId: "d", baseline: { runId: null, score: 1, passed: true }, candidate: null, direction: "changed" };
      const f = await fixture({ status: 200, body: { ...comparison, rows: [...neutral, lost] } });
      const gated = await f.run(...args, "--fail-on-regression");
      // Only the control row d (a lost baseline pass) fails the gate; a, b and c are counted but never fail it.
      expect(gated.code).toBe(1); expect(gated.error).toBe("experiment: 1 rows failed the regression gate\n");
      expect(gated.text.split("\n")[2]).toBe("rows: 0 improved, 0 regressed, 1 unchanged, 3 changed (1 of them lost a baseline pass)");
    });
    it("exits 0 with --fail-on-regression when nothing regressed", async () => {
      const f = await fixture({ status: 200, body: clean });
      const gated = await f.run(...args, "--fail-on-regression");
      expect(gated.code).toBe(0); expect(gated.text).toContain("rows: 1 improved, 0 regressed, 1 unchanged");
    });
    it("keeps --json unchanged and follows the same exit rule", async () => {
      const bad = await fixture({ status: 200, body: mixed }), good = await fixture({ status: 200, body: clean });
      const failed = await bad.run(...args, "--json", "--fail-on-regression");
      expect(failed.code).toBe(1); expect(failed.text).toBe(`${JSON.stringify(mixed)}\n`);
      expect(failed.error).toBe("experiment: 1 rows failed the regression gate\n");
      const ungated = await bad.run(...args, "--json"); expect(ungated.code).toBe(0); expect(ungated.error).toBe("");
      const passed = await good.run(...args, "--json", "--fail-on-regression");
      expect(passed.code).toBe(0); expect(passed.text).toBe(`${JSON.stringify(clean)}\n`); expect(passed.error).toBe("");
    });
    it("refuses --fail-on-regression on list and get and a repeat, without a request", async () => {
      const f = await fixture();
      for (const bad of [["list", "--fail-on-regression"], ["get", "candidate", "--fail-on-regression"]]) {
        expect(await f.run(...bad)).toEqual({ code: 2, text: "", error: "experiment: --fail-on-regression applies to compare only.\n" });
      }
      expect((await f.run(...args, "--fail-on-regression", "--fail-on-regression")).code).toBe(2);
      expect(f.seen).toHaveLength(0);
    });
    it("documents the flag in the usage line and help", async () => {
      expect(EXPERIMENT_REMOTE_USAGE[2]).toContain("[--fail-on-regression]");
      const f = await fixture(), help = await f.invoke(["compare", "--help"]);
      expect(help.text).toContain("--fail-on-regression exits 1 when any row regressed or lost a pass the baseline had (failed, unscored or missing in the candidate).");
    });
  });
  it("prints help without configuration or a request", async () => {
    const f = await fixture(); const help = await f.invoke(["compare", "--help"]);
    expect(help.code).toBe(0); expect(help.text).toContain(EXPERIMENT_REMOTE_USAGE[2]); expect(f.seen).toHaveLength(0);
    const all = await f.invoke(["help"], true); expect(all.text).toContain("omega experiment run"); expect(all.text).toContain("omega experiment compare");
  });
});
