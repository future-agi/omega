// omega serve on a root langgraph.json it cannot run: the project still opens empty (as before), but the start output,
// GET /health and GET /studio/v1/info all say why and how to fix it, with fixed text only.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { mintServeToken } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { serveCommand } from "./serve-command.js";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

async function serve(config: unknown, run: (base: string, token: string, lines: string[], errors: string[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-refusal-"));
  writeFileSync(path.join(dir, "langgraph.json"), JSON.stringify(config));
  writeFileSync(path.join(dir, "agent.mjs"), "export const graph = {};\n");
  const token = mintServeToken();
  const port = await freePort();
  const lines: string[] = [], errors: string[] = [];
  const previous = process.env.OMEGA_SERVE_TOKEN;
  process.env.OMEGA_SERVE_TOKEN = token;
  const stop = new AbortController();
  const running = serveCommand(["--project", dir, "--port", String(port), "--store", path.join(dir, "serve.sqlite")],
    { print: (line) => lines.push(line), printError: (line) => errors.push(line), stop: stop.signal });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 200 && !lines.some((line) => line.includes("URL")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    await run(base, token, lines, errors);
  } finally {
    stop.abort();
    await running;
    if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const REASON = "Unsupported LangGraph execution setting: dockerfile_lines.";
const FIX = "remove it; Omega builds the image itself.";

describe("omega serve with a langgraph.json it cannot run", () => {
  it("says why on stderr, answers /health 503 with the refusal reason, and reports it in /studio/v1/info", { timeout: 60_000 }, async () => {
    await serve({ graphs: { agent: "./agent.mjs:graph" }, dockerfile_lines: ["RUN echo do-not-echo-this-value"] }, async (base, token, lines, errors) => {
      expect(lines.join("\n")).toContain("Omega agent server:");
      expect(lines.join("\n")).toContain("0 entries");
      expect(errors).toEqual([`langgraph.json was not loaded: ${REASON} Fix: ${FIX}`]);
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(503);
      expect(await health.json()).toMatchObject({ status: "unavailable", reason: "langgraph_json_refused", detail: `${REASON} Fix: ${FIX}` });
      const info = await fetch(`${base}/studio/v1/info`, { headers: { authorization: `Bearer ${token}` } });
      expect((await info.json() as { project: unknown }).project).toMatchObject({
        entries: 0, skipped: [{ file: "langgraph.json", reason: REASON, fix: FIX }]
      });
      expect(JSON.stringify([lines, errors])).not.toContain("do-not-echo");
    });
  });

  it("starts without a refusal for root env and node settings", { timeout: 60_000 }, async () => {
    await serve({ graphs: { agent: "./agent.mjs:graph" }, node_version: "22", env: { GRAPH_TEST_SETTING: "inline-value" } }, async (base, _token, _lines, errors) => {
      expect(errors).toEqual([]);
      const health = await fetch(`${base}/health`);
      expect(await health.json()).not.toHaveProperty("reason");
    });
  });
});
