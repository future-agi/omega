import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

/** An OMEGA_HOME that does not exist, so no stored Connect credential or config leaks into a test. */
function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { OMEGA_HOME: "/tmp/omega-web-agent-env-" + Math.random().toString(36).slice(2), ...extra } as NodeJS.ProcessEnv;
}

function text(message: Message | undefined): string {
  if (message === undefined) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** Records the system prompt of each user turn; answers the model-skeptic verifier as a model would. */
class SystemPromptCapture implements ModelProvider {
  readonly id = "capture";
  readonly supports = ["text"] as const;
  readonly systems: string[] = [];
  readonly toolNames: string[][] = [];
  private answer(request: ModelRequest): string {
    const last = [...request.messages].reverse().find((m) => m.role === "user");
    if (text(last).includes("VERDICT:")) return "VERDICT: CORRECT";
    this.toolNames.push((request.tools ?? []).map((tool) => tool.name));
    this.systems.push(request.messages.filter((m) => m.role === "system").map(text).join("\n"));
    return "noted";
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: this.answer(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const content = this.answer(request);
    yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response: { content } };
  }
}

describe("omega web — the served agent", () => {
  let handle: WebChatServerHandle | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("serves the agent a spec names: its name and its instructions", async () => {
    const provider = new SystemPromptCapture();
    handle = await createWebChatServer({
      provider,
      env: isolatedEnv(),
      agentSpec: { id: "billing-desk", name: "Billing Desk", instructions: "Answer billing questions for Acme only." } as AgentSpec
    });
    const overview = (await (await fetch(`${handle.url}/api/overview`, { headers: { cookie: handle.cookie } })).json()) as { overview: { agent: string } };
    expect(overview.overview.agent).toBe("Billing Desk");
    const reply = await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "What is my balance?", sessionId: "s1" })
    });
    expect(reply.status).toBe(200);
    expect(provider.systems.at(-1)).toContain("Answer billing questions for Acme only.");
  });

  it("--tools narrows what the model is shown: core drops browser_*, none sends no tools", async () => {
    for (const [toolSelection, check] of [
      ["all", (names: string[]) => names.length > 10],
      ["core", (names: string[]) => names.length > 5 && !names.some((name) => name.startsWith("browser_"))],
      ["none", (names: string[]) => names.length === 0],
      ["file_read,web_search", (names: string[]) => names.slice().sort().join() === "file_read,web_search"]
    ] as const) {
      const provider = new SystemPromptCapture();
      handle = await createWebChatServer({ provider, env: isolatedEnv(), toolSelection });
      const reply = await fetch(`${handle.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: handle.cookie },
        body: JSON.stringify({ message: "hi", sessionId: `tools-${toolSelection}` })
      });
      expect(reply.status).toBe(200);
      expect(check(provider.toolNames.at(-1) ?? ["<no request>"]), `--tools ${toolSelection}: ${provider.toolNames.at(-1)?.length} tools`).toBe(true);
      await handle.close();
      handle = undefined;
    }
  });

  it("serves the built-in agent when no spec is given", async () => {
    handle = await createWebChatServer({ backend: "echo", env: isolatedEnv() });
    const overview = (await (await fetch(`${handle.url}/api/overview`, { headers: { cookie: handle.cookie } })).json()) as { overview: { agent: string } };
    expect(overview.overview.agent).toBe("Omega Web Chat");
  });

  it("--backend vertex resolves the house model from a service-account file, without a network call", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-web-vertex-"));
    dirs.push(dir);
    const keyFile = path.join(dir, "sa.json");
    writeFileSync(keyFile, JSON.stringify({
      client_email: "omega-web@test-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
      project_id: "test-project"
    }), "utf8");
    handle = await createWebChatServer({ backend: "vertex", env: isolatedEnv({ GOOGLE_APPLICATION_CREDENTIALS: keyFile }) });
    const overview = (await (await fetch(`${handle.url}/api/overview`, { headers: { cookie: handle.cookie } })).json()) as { overview: { model: string } };
    expect(overview.overview.model).toBe("vertex:gemini-3.5-flash");
  });

  it("--backend vertex with no credential is refused before binding, naming the variable and omega web", async () => {
    await expect(createWebChatServer({ backend: "vertex", env: isolatedEnv() }))
      .rejects.toThrow(/GOOGLE_APPLICATION_CREDENTIALS[\s\S]*omega web --backend vertex/);
  });
});
