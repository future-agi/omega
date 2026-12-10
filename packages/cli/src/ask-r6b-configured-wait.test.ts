import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { traceRemoteCommand } from "./trace-remote.js";

it("trace get --tree reports recorded wait settings separately from wall time", async () => {
  const runId = "run-1", startedAt = "2026-11-20T00:00:00.000Z";
  const nodes = [{ askWait: { timeoutMs: 3_000, limit: 2 }, result: { timeoutMs: 4_000 } }, { result: { timeoutMs: 4_000 } }, {}]
    .map((fields, i) => ({ id: `tool:${i}`, nodeId: "agent", parentId: null, kind: "tool", status: "succeeded", startedAt, durationMs: 8_700,
      call: { callId: `send-${i}`, toolName: "ask_agent", durationMs: 8_700, ask: { status: "timed_out", code: "ask_timeout", agentId: "desk",
        collectedBy: { callId: `collect-${i}`, afterMs: 9_300, status: "failed" } }, ...fields } }));
  const tree = { runId, status: "succeeded", live: false, wallMs: 9_350, modelCalls: 0, toolCalls: nodes.length,
    tokens: { input: 0, output: 0, total: 0 }, cost: { usd: null }, nodes };
  const dir = await mkdtemp(join(tmpdir(), "trace-configured-wait-"));
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "synthetic-local-trace-token-000000\n");
  const server = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(tree)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let stdout = "", stderr = "";
    const code = await traceRemoteCommand(["get", "--run", runId, "--tree", "--server", url, "--token-file", tokenFile],
      { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
    expect(code, stderr).toBe(0);
    const lines = stdout.split("\n").filter((line) => line.includes("collect failed"));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("collect-0, 9.3 s after the ask · stopped waiting at 3.0 s · check ask_agent_result's code with --tree --json  8700ms");
    expect(lines[1]).toContain("collect-1, 9.3 s after the ask · stopped waiting at 4.0 s · check ask_agent_result's code with --tree --json  8700ms");
    expect(lines[2]).not.toContain("stopped waiting at");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
