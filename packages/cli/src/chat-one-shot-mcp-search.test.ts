import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-one-shot-mcp-"));
  vi.stubEnv("OMEGA_HOME", root);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** The tools the model is offered on the first request of `omega chat "…"`. */
async function offeredTools(serverTools: number): Promise<string[]> {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      return { content: "done" };
    },
  };
  writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({ mcpServers: [{ name: "team", command: "unused" }] }),
    "utf8",
  );
  await chatCommand(["hi"], {
    stdout: { write: () => true },
    stderr: { write: () => true },
    isTty: false,
    env: { OMEGA_HOME: root },
    workspace: root,
    provider,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    mcpClientFactory: () => ({
      async listTools() {
        return Array.from({ length: serverTools }, (_, i) => ({
          name: `job_${i}`,
          description: `job ${i}`,
          inputSchema: { type: "object" as const },
        }));
      },
      async callTool() {
        return { content: ["ok"] };
      },
    }),
  });
  const withTools = requests.find((request) => (request.tools ?? []).length > 0);
  return (withTools?.tools ?? []).map((tool) => tool.name);
}

describe('omega chat "…" with MCP servers', () => {
  it("offers a few tools directly", async () => {
    expect((await offeredTools(2)).filter((name) => name.includes("job_"))).toHaveLength(2);
  });

  it("offers the search that reaches the tools when there are too many to list", async () => {
    const names = await offeredTools(30);
    expect(names.filter((name) => name.includes("job_"))).toHaveLength(0);
    expect(names).toContain("tool_search");
  });
});
