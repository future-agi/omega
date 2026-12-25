/**
 * The provider refuses its default model, which nobody named: the full screen offers another model of the same provider and
 * sends the kept message there, once. Real key, provider class and model switch; only the provider's answers are scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import { startModel } from "../start-default-model.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiAccessQuestion, TuiEventHandlers, TuiStatus } from "./types.js";

const NVIDIA = VENDOR_PROFILES.nvidia.defaultModel;
const SUPER = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const NOT_OPEN = {
  status: 404,
  title: "Not Found",
  detail:
    "Function '84bf12ff-edbd-4435-baea-0fa6a7453d2e': Not found for account 'fixture-account'",
};
const wait = { timeout: 30_000 };

let home: string;
const open: ChatTuiController[] = [];
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-refused-default-"));
});
afterEach(async () => {
  for (const live of open.splice(0)) await (live.shutdown?.() ?? Promise.resolve(live.stop()));
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const answer = (): Response => {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const text = `${chunk({ role: "assistant", content: "an answer" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
};

async function chatOnNvidia(args: readonly string[] = [], more: NodeJS.ProcessEnv = {}) {
  const asked: string[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const times = String(init?.body).split("message one").length - 1;
    if (init?.method !== "POST" || times === 0) return new Response("{}", { status: 404 });
    const { model } = JSON.parse(String(init.body)) as { model: string };
    asked.push(url.hostname === "integrate.api.nvidia.com" ? `${model} ${times}` : url.hostname);
    return model === NVIDIA ? Response.json(NOT_OPEN, { status: 404 }) : answer();
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: home,
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    NVIDIA_API_KEY: "fixture-nvidia",
    ...more,
  };
  const live = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: home, env, fetch: fetchStub },
    args: ["--backend", "nvidia", "--no-society-auto", "--max-retries", "0", ...args],
    workspaceRoot: home,
  });
  open.push(live);
  const messages: string[] = [];
  const failed: string[] = [];
  const statuses: TuiStatus[] = [];
  let question: TuiAccessQuestion | undefined;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      if (message.verboseOnly !== true) messages.push(message.text);
      if (message.failed !== undefined) failed.push(message.failed);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status as TuiStatus),
    onApproval: (request) => live.resolveApproval(request.id, "deny"),
    onModelOptions: () => {},
    onAccessQuestion: (next) => {
      question = next;
    },
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  const settled = () => statuses.filter((status) => status.settledTurn === true).length;
  return { live, asked, messages, failed, settled, env, question: () => question };
}

it("asks once, goes on with the chosen model of the same provider, and starts there the next time", async () => {
  const chat = await chatOnNvidia();
  chat.live.submit("message one");
  await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
  expect(chat.messages).toContain(`Your NVIDIA key can't use ${NVIDIA}. Your message is kept.`);
  expect(chat.messages.join("\n")).not.toMatch(/fixture-account|Diagnosis|TUI-TURN/u);
  expect(chat.failed).toEqual(["NVIDIA refused the model"]);
  const [first, ...others] = chat.question()!.choices;
  expect(first).toMatchObject({ kind: "go-on", vendor: "nvidia", model: SUPER });
  expect(others.at(-1)).toEqual({ kind: "not-now", label: "Not now" });

  expect(await chat.live.switchModel!("nvidia", SUPER)).toMatchObject({ ok: true });
  expect(chat.question()).toBeUndefined();
  await vi.waitFor(() => expect(chat.settled()).toBeGreaterThan(0), wait);
  expect(chat.asked).toEqual([`${NVIDIA} 1`, `${SUPER} 1`]);
  expect(chat.messages).toContain(
    `New chats with NVIDIA start on ${SUPER} from now on. To choose another: /model`,
  );
  expect(startModel("nvidia", "apiKey", chat.env)).toBe(SUPER);
}, 90_000);

it("asks before the message goes to another provider that is connected too", async () => {
  const chat = await chatOnNvidia([], { GROQ_API_KEY: "fixture-groq" });
  chat.live.submit("message one");
  await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
  expect(
    chat.question()?.choices.map((choice) => ("vendor" in choice ? choice.vendor : "")),
  ).toEqual(["nvidia", "nvidia", "nvidia", ""]);
  chat.live.dismissAccessQuestion!();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(chat.asked).toEqual([`${NVIDIA} 1`]);
}, 90_000);

it("asks also where a setting lets another provider take over and none is connected", async () => {
  const chat = await chatOnNvidia([], { OMEGA_ALLOW_REMOTE_FAILOVER: "1" });
  chat.live.submit("message one");
  await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
}, 90_000);

it("asks nothing about a model that the person named", async () => {
  const chat = await chatOnNvidia(["--model", NVIDIA]);
  chat.live.submit("message one");
  await vi.waitFor(() => expect(chat.messages.join("\n")).toContain("may not use it"), wait);
  expect(chat.question()).toBeUndefined();
  expect(chat.asked).toEqual([`${NVIDIA} 1`]);
}, 90_000);
