// `omega gaia run` end to end over a REAL HTTP server that speaks Ollama's /api/chat: the CLI builds
// the provider from `--model ollama:...` + an `--env` file (OLLAMA_HOST), runs the held-out loop,
// and grades with GAIA's scorer. The server records every request body, so the producer-independence
// promise (the solver sees the question, never the gold) is asserted on the wire, not assumed.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gaiaCommand } from "./gaia-command.js";

const ANSWERS: Record<string, string> = {
  "capital of france": "Paris",
  "two plus two": "4",
  "primary colors": "red, blue, yellow"
};

let server: Server;
let host: string;
let dir: string;
const requestBodies: string[] = [];

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-gaia-run-"));
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requestBodies.push(body);
      const text = body.toLowerCase();
      const key = Object.keys(ANSWERS).find((k) => text.includes(k));
      if (text.includes("explode")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "model backend exploded" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "m", created_at: new Date().toISOString(), message: { role: "assistant", content: key ? ANSWERS[key] : "no idea" }, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 2 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});

async function gaia(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const o = vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write);
  const e = vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => { err += String(c); return true; }) as typeof process.stderr.write);
  try {
    return { code: await gaiaCommand(argv), out, err };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

async function files(): Promise<{ tasks: string; env: string }> {
  const tasks = path.join(dir, "tasks.json");
  await writeFile(tasks, JSON.stringify([
    { id: "geo", question: "What is the capital of France?", gold: "paris", level: 1 },
    { id: "math", question: "What is two plus two?", gold: "4" },
    { id: "wrong", question: "Name the primary colors.", gold: "red, green, blue" },
    { id: "boom", question: "Please explode.", gold: "UNREACHABLE-GOLD-SENTINEL" }
  ]));
  const env = path.join(dir, "env");
  await writeFile(env, `# comment\nOLLAMA_HOST="${host}"\n`);
  return { tasks, env };
}

describe("omega gaia run over a real HTTP model", () => {
  it("grades each task by GAIA exact-match rules, prints per-task PASS/FAIL and the pass-rate", async () => {
    const f = await files();
    const r = await gaia(["run", "--tasks", f.tasks, "--env", f.env, "--model", "ollama:qwen-test"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("[gaia] 4 task(s) · tiers: ollama:qwen-test");
    expect(r.out).toMatch(/PASS geo \(ollama:qwen-test\)/);
    expect(r.out).toMatch(/PASS math/);
    expect(r.out).toMatch(/FAIL wrong/);
    expect(r.out).toMatch(/FAIL boom .*— /);
    expect(r.out).toContain("held-out pass-rate: 2/4 (50.0%)");
    expect(r.out).toContain("calibration: meanConf(pass)=");
  }, 60_000);

  it("--json prints the structured summary with the scorer id and no per-task chatter", async () => {
    const f = await files();
    const r = await gaia(["run", "--tasks", f.tasks, "--env", f.env, "--model", "ollama:qwen-test", "--max", "2", "--json"]);
    expect(r.code).toBe(0);
    const summary = JSON.parse(r.out);
    expect(summary).toMatchObject({ total: 2, passed: 2, passRate: 1 });
    expect(typeof summary.scorer).toBe("string");
    expect(r.out).not.toContain("[gaia]");
  }, 60_000);

  it("the solver is handed the question only: the gold never reaches the model over the wire", async () => {
    const f = await files();
    requestBodies.length = 0;
    await gaia(["run", "--tasks", f.tasks, "--env", f.env, "--model", "ollama:qwen-test"]);
    expect(requestBodies.length).toBeGreaterThanOrEqual(4);
    const wire = requestBodies.join("\n").toLowerCase();
    expect(wire).toContain("capital of france");
    expect(wire).not.toContain("unreachable-gold-sentinel");
    expect(wire).not.toContain("red, green, blue");
  }, 60_000);

  it("a malformed --max is refused instead of silently running every task", async () => {
    const f = await files();
    const r = await gaia(["run", "--tasks", f.tasks, "--env", f.env, "--model", "ollama:qwen-test", "--max", "lots"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--max must be a positive integer");
    const zero = await gaia(["run", "--tasks", f.tasks, "--env", f.env, "--model", "ollama:qwen-test", "--max", "0"]);
    expect(zero.code).toBe(2);
  }, 60_000);

  it("fails closed on usage and input errors with the documented exit codes", async () => {
    const f = await files();
    expect((await gaia(["frob"])).code).toBe(2);
    const noTasks = await gaia(["run"]);
    expect(noTasks).toMatchObject({ code: 2 });
    expect(noTasks.err).toContain("--tasks <tasks.json> is required");
    const missing = await gaia(["run", "--tasks", path.join(dir, "nope.json")]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("could not load tasks");
    const notArray = path.join(dir, "obj.json");
    await writeFile(notArray, "{}");
    expect((await gaia(["run", "--tasks", notArray])).err).toContain("tasks file must be a JSON array");
    const badEnv = await gaia(["run", "--tasks", f.tasks, "--env", path.join(dir, "no-env"), "--model", "ollama:x"]);
    expect(badEnv.code).toBe(2);
    expect(badEnv.err).toContain("could not load --env");
  }, 60_000);

  it("with no --model and no provider credentials in scope it exits 1 naming the keys to set", async () => {
    const f = await files();
    const saved = { ...process.env };
    for (const k of ["GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_CREDS"]) delete process.env[k];
    try {
      const r = await gaia(["run", "--tasks", f.tasks]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no model tiers available");
    } finally {
      Object.assign(process.env, saved);
    }
  }, 60_000);
});
