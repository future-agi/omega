// createChatBackgroundRuntime hands the policy it was given to each worktree lane's surface attestation, and a lane with no
// browser tool says `no-browser` whatever the policy.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ToolDefinition
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import type { ChatBrowserOriginPolicy } from "./browser-origin-policy.js";

const provider: ModelProvider = { id: "policy-lane", supports: ["text"], generate: async () => ({ content: "lane done" }) };
const browserOpen = defineTool({
  name: "browser_open",
  description: "Stand-in browser tool.",
  inputSchema: { type: "object" },
  annotations: { provenance: { kind: "local" } },
  execute: () => ({ ok: true })
});
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function laneAttestation(tools: readonly ToolDefinition[], browserOriginPolicy: ChatBrowserOriginPolicy) {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-lane-policy-"));
  dirs.push(workspace);
  for (const args of [["init"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
  writeFileSync(path.join(workspace, "f.txt"), "x\n");
  execFileSync("git", ["add", "f.txt"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: workspace, stdio: "ignore" });
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [...tools] });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: tools.map((tool) => tool.name) };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-policy", workspaceId: "project" },
    metadata: { chatSessionId: "lane-policy", projectId: "project" }
  });
  const runtime = await createChatBackgroundRuntime({
    app,
    provider,
    memory,
    tools: [...tools],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "lane-policy",
    projectId: "project",
    workspaceRoot: workspace,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    browserOriginPolicy,
    sleep: async () => {},
    maxRetries: 0,
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Change files." }]
  });
  await runtime.startBackgroundTask("coder touch nothing", false);
  await Promise.allSettled(runtime.tasks.map((task) => task.promise));
  const task = runtime.tasks[0];
  expect(task?.status).toBe("done");
  return task?.surfaceParity?.facts.browserOriginPolicy;
}

describe("createChatBackgroundRuntime browserOriginPolicy", () => {
  it("attests the policy it was given on a lane that mounts a browser tool", async () => {
    expect(await laneAttestation([browserOpen], { allowedOrigins: null, deniedOrigins: ["https://ads.example.test", "*.tracker.test"], blockIpLiterals: true })).toEqual({
      known: true,
      value: { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 2, ipLiteralsBlocked: true }
    });
    expect(await laneAttestation([browserOpen], { allowedOrigins: ["https://docs.example.test"], deniedOrigins: [], blockIpLiterals: false })).toEqual({
      known: true,
      value: { kind: "allowlist", origins: ["https://docs.example.test"] }
    });
  });

  it("states no-browser, whatever the policy, when the lane mounts no browser tool", async () => {
    expect(await laneAttestation([], { allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true })).toEqual({
      known: true,
      value: { kind: "no-browser" }
    });
  });
});
