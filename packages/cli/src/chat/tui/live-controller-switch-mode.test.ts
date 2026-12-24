/**
 * The approval mode the model reads after a switch of model or provider. The switch gave the chat a newly composed
 * prompt that the refresh before each turn did not know as its own, so from then on `/mode plan` changed the screen
 * and the gate while the model still read the mode of the moment it was switched.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const FACT = "The user prefers postgres for the sim project";
const WRITE = "x remember that I prefer postgres, and write that to the file made.txt";
let root = "";
let controller: ChatTuiController | undefined;
afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

class CountingMemory extends InMemoryMemoryStore {
  factsSaved = 0;
  override async put(...args: Parameters<InMemoryMemoryStore["put"]>) {
    if (JSON.stringify(args[0]).includes(FACT)) this.factsSaved += 1;
    return super.put(...args);
  }
}

interface Sent {
  readonly host: string;
  readonly messages: readonly { readonly role: string; readonly content?: unknown }[];
}

const toolCall = (index: number, name: string, args: object): object => ({
  index,
  id: `${name}-1`,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

/** A chat on two scripted servers, `fast` and `slow`. The message WRITE is answered with two write calls. */
async function startChat() {
  root = mkdtempSync(path.join(tmpdir(), "omega-switch-mode-"));
  const home = path.join(root, "home");
  const workspaceRoot = path.join(root, "ws");
  mkdirSync(home);
  mkdirSync(workspaceRoot);
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: {
        fast: { baseUrl: "http://127.0.0.1:9/v1", auth: { env: "FAST_KEY" } },
        slow: { baseUrl: "http://127.0.0.1:10/v1", auth: { env: "SLOW_KEY" } },
      },
      models: [
        { id: "model-a", provider: "fast", contextWindow: 200_000 },
        { id: "model-b", provider: "slow", contextWindow: 200_000 },
      ],
    }),
  );
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("FAST_KEY", "fast-test");
  vi.stubEnv("SLOW_KEY", "slow-test");
  vi.stubEnv("OPENROUTER_API_KEY", "fixture-key");
  resetModelRegistryCache();
  const sent: Sent[] = [];
  /** The status a server answers with, while it has one. */
  const failing: Record<string, number> = {};
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method !== "POST") return new Response("{}", { status: 404 });
    const { messages } = JSON.parse(String(init.body)) as Pick<Sent, "messages">;
    const last = messages.at(-1);
    const own = JSON.stringify(messages).includes("- Approval posture: ");
    const host = url.port === "9" ? "fast" : url.port === "10" ? "slow" : url.hostname;
    if (own) sent.push({ host, messages });
    if (host in failing) return new Response("{}", { status: failing[host]! });
    const delta =
      own && last?.role === "user" && JSON.stringify(last.content).includes(WRITE)
        ? {
            role: "assistant",
            tool_calls: [
              toolCall(0, "file_write", { path: "made.txt", content: "made" }),
              toolCall(1, "remember", { fact: FACT }),
            ],
          }
        : { role: "assistant", content: "ok" };
    const chunks = [
      {
        id: "c1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: null }],
      },
      {
        id: "c1",
        object: "chat.completion.chunk",
        choices: [
          { index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ];
    return new Response(
      `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const statuses: Partial<TuiStatus>[] = [];
  const notes: string[] = [];
  const ignore = (): void => {};
  const memory = new CountingMemory();
  const live = createLiveTuiController({
    io: { memory, workspace: workspaceRoot, env: { ...process.env }, fetch: fetchStub },
    args: ["--backend", "fast", "--model", "model-a", "--no-society-auto", "--max-retries", "2"],
    workspaceRoot,
  });
  controller = live;
  await live.start({
    onMessage: (message) => notes.push(message.text),
    onStreamDelta: ignore,
    onStreamEnd: ignore,
    onTool: ignore,
    onThinking: ignore,
    onApproval: ignore,
    onModelOptions: ignore,
    onSocietyTree: ignore,
    onExit: ignore,
    onStatus: (next: Partial<TuiStatus>) => statuses.push(next),
  } as TuiEventHandlers);
  live.setWorkflowMode?.("direct");
  return {
    live,
    failing,
    asked: () => sent.map((request) => request.host),
    made: path.join(workspaceRoot, "made.txt"),
    memory,
    /** Sends a message; returns what the turn's requests held, and the last mode they state. */
    async send(text: string) {
      const [from, since] = [statuses.length, sent.length];
      live.submit(text);
      await vi.waitFor(
        () =>
          expect(
            statuses.slice(from).some((status) => status.settledTurn === true),
            JSON.stringify(notes),
          ).toBe(true),
        { timeout: 30_000 },
      );
      const requests = sent.slice(since);
      expect(requests.length).toBeGreaterThan(0);
      const answered = requests.at(-1)!;
      const whole = JSON.stringify(answered.messages);
      return {
        host: answered.host,
        hosts: [...new Set(requests.map((request) => request.host))],
        mode: [...whole.matchAll(/- Approval posture: ([\w-]+)/gu)].at(-1)?.[1],
        tools: requests
          .flatMap((r) => r.messages.filter((m) => m.role === "tool"))
          .map((m) => String(m.content)),
      };
    },
    async switchTo(vendor: "fast" | "slow") {
      const model = vendor === "fast" ? "model-a" : "model-b";
      expect(await live.switchModel!(vendor, model)).toEqual(
        expect.objectContaining({ ok: true, vendor }),
      );
    },
  };
}

describe("the approval mode after a switch of model", () => {
  it("plan mode chosen after the switch still refuses every write", async () => {
    const chat = await startChat();
    chat.live.setPermissionMode?.("full-access");
    await chat.switchTo("slow");
    chat.live.setPermissionMode?.("plan");
    const refused = await chat.send(WRITE);
    expect(refused.host).toBe("slow");
    expect(refused.tools.length).toBeGreaterThanOrEqual(2);
    for (const result of refused.tools) expect(result).toContain('"refusedBy":"plan_mode"');
    expect(existsSync(chat.made)).toBe(false);
    expect(chat.memory.factsSaved).toBe(0);
    // The same two calls write as soon as the mode allows it.
    chat.live.setPermissionMode?.("full-access");
    await chat.send(WRITE);
    expect(existsSync(chat.made)).toBe(true);
    expect(chat.memory.factsSaved).toBeGreaterThan(0);
  }, 90_000);

  it("the model reads the mode chosen after the switch, and each later one", async () => {
    const chat = await startChat();
    chat.live.setPermissionMode?.("full-access");
    expect(await chat.send("one")).toMatchObject({ host: "fast", mode: "full-access" });
    await chat.switchTo("slow");
    expect(await chat.send("two")).toMatchObject({ host: "slow", mode: "full-access" });
    chat.live.setPermissionMode?.("plan");
    expect(await chat.send("three")).toMatchObject({ host: "slow", mode: "plan" });
    chat.live.setPermissionMode?.("default");
    expect(await chat.send("four")).toMatchObject({ host: "slow", mode: "default" });
  }, 90_000);

  it("the model reads the mode chosen after a failover that was taken back", async () => {
    const chat = await startChat();
    chat.live.setPermissionMode?.("full-access");
    chat.failing["fast"] = 503;
    chat.failing["openrouter.ai"] = 401;
    const [back] = await Promise.all([
      chat.send("one"),
      // `fast` is well again once the other server refused the key: the chat goes back to it.
      vi
        .waitFor(() => expect(chat.asked()).toContain("openrouter.ai"), { timeout: 20_000 })
        .then(() => {
          delete chat.failing["fast"];
        }),
    ]);
    expect(back).toMatchObject({ host: "fast", mode: "full-access" });
    chat.live.setPermissionMode?.("plan");
    expect(await chat.send("two")).toMatchObject({ host: "fast", mode: "plan" });
  }, 90_000);

  it("the model reads the mode chosen after a failover that stays", async () => {
    const chat = await startChat();
    chat.live.setPermissionMode?.("full-access");
    chat.failing["fast"] = 503;
    expect(await chat.send("one")).toMatchObject({ host: "openrouter.ai", mode: "full-access" });
    chat.live.setPermissionMode?.("plan");
    expect(await chat.send("two")).toMatchObject({ host: "openrouter.ai", mode: "plan" });
  }, 90_000);
});
