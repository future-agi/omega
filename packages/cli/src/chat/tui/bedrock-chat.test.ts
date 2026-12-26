/**
 * A chat on Amazon Bedrock, from the launch arguments to the requests that would leave the machine: line mode, `--json`
 * and the full-screen controller, each over a stand-in for Bedrock's ConverseStream. `sent` holds the model id of every
 * request, which is what the account is billed for.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeAwsEventStreamMessage, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "../../backend-provider.js";
import { chatCommand } from "../../chat-command.js";
import { coreRouteModelId } from "../../run-spec-file.js";
import { resolveChatBackend } from "../backend-resolution.js";
import { resolveBedrockModel } from "../bedrock-model-switch.js";
import { setProjectChatModelChoice } from "../config.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTypedModelTarget } from "./model-query.js";
import type { ChatTuiController, TuiEventHandlers, TuiModelOption } from "./types.js";
const MODEL = "amazon.nova-lite-v1:0";
const PART = "Part of an answer";
const BEDROCK = "bedrock-runtime.us-east-1.amazonaws.com";
/** A person's own OpenAI-compatible endpoint, which answers every request. */
const OWN = "https://models.example.test/v1";
const ownEndpointAnswer = (): Response => {
  const part = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  return new Response(
    `${part({ role: "assistant", content: "Own answer." }, null)}${part({}, "stop")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
};
/**
 * One reply: a status, or a stream that ends cleanly (`end`) or by a dropped connection (`drop`) after the named point.
 */
type Reply = 500 | "whole" | `${"end" | "drop"} after ${"start" | "text" | "stop"}`;
const event = (type: string, payload: object): Uint8Array =>
  encodeAwsEventStreamMessage({
    headers: { ":message-type": "event", ":event-type": type },
    payload: JSON.stringify(payload),
  });
const usage = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };
function respond(reply: Reply): Response {
  if (reply === 500) return Response.json({ message: "internal error" }, { status: 500 });
  const text = reply === "whole" ? "All of it." : PART;
  const frames = [
    event("messageStart", { role: "assistant" }),
    event("contentBlockDelta", { contentBlockIndex: 0, delta: { text } }),
    event("messageStop", { stopReason: "end_turn" }),
    event("metadata", { usage }),
  ];
  const sentFrames = reply.endsWith("start")
    ? 1
    : reply.endsWith("text")
      ? 2
      : reply.endsWith("stop")
        ? 3
        : 4;
  const pending = frames.slice(0, sentFrames);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = pending.shift();
      if (next !== undefined) return controller.enqueue(next);
      if (!reply.startsWith("drop")) return controller.close();
      const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
      controller.error(new TypeError("terminated", { cause }));
    },
  });
  return new Response(body, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
}
const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});
/** A project and a home of its own, and a Bedrock that gives `replies` in turn (the last one from then on). */
function world(...replies: readonly Reply[]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-bedrock-chat-"));
  roots.push(root);
  const workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  vi.stubEnv("OMEGA_HOME", home);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    AWS_BEARER_TOKEN_BEDROCK: ["bedrock", "stand", "in"].join("-"),
    AWS_REGION: "us-east-1",
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  } as NodeJS.ProcessEnv;
  const sent: string[] = [];
  const fetchStub = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(target instanceof Request ? target.url : String(target));
    if (typeof init?.body !== "string") return Response.json({ data: [] });
    const model = /^\/model\/([^/]+)\/converse/u.exec(url.pathname)?.[1];
    sent.push(url.host === BEDROCK && model !== undefined ? decodeURIComponent(model) : url.href);
    if (url.host !== BEDROCK) return ownEndpointAnswer();
    return respond(replies[Math.min(sent.length, replies.length) - 1]!);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  /** `omega chat` in line mode: one prompt, or typed lines when `lines` is given. */
  const line = async (args: readonly string[], lines?: Iterable<string>, atTerminal = false) => {
    let out = "";
    async function* stdin() {
      yield* lines ?? [];
    }
    const code = await chatCommand(
      [...(lines === undefined ? ["hello"] : []), ...args, "--no-tui", "--no-onboarding", "--lean"],
      {
        stdout: { write: (text: string) => ((out += text), true) },
        ...(lines !== undefined ? { stdin: stdin() } : {}),
        isTty: atTerminal,
        stdinIsTty: atTerminal,
        workspace,
        fetch: fetchStub,
        env,
      },
    );
    return { code, out };
  };
  /** The full-screen chat's controller; `turn` sends one message and waits until the turn is over. */
  const fullScreen = async (args: readonly string[]) => {
    const messages: string[] = [];
    let busy = false;
    let list: readonly TuiModelOption[] = [];
    let vendor: string | undefined;
    const handlers: TuiEventHandlers = {
      onMessage: (message) => void messages.push(message.text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if (status.busy !== undefined) busy = status.busy;
        if (status.vendor !== undefined) vendor = status.vendor;
      },
      onApproval: () => {},
      onModelOptions: (next) => void (list = next),
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const controller = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), workspace, fetch: fetchStub, env },
      args: [...args, "--no-society-auto", "--lean"],
      workspaceRoot: workspace,
    });
    controllers.push(controller);
    await controller.start(handlers);
    const turn = async (text: string) => {
      controller.submit(text);
      await vi.waitFor(() => expect(busy).toBe(true), { timeout: 10_000 });
      await vi.waitFor(() => expect(busy).toBe(false), { timeout: 40_000 });
    };
    /** `/model <query>` as the screen reads it: what it means, and the switch when it is one. */
    const typeModel = async (query: string) => {
      const target = resolveTypedModelTarget(query, list, undefined, vendor);
      if (target.kind !== "switch") return target;
      return await controller.switchModel!(target.vendor, target.modelId);
    };
    return { controller, turn, typeModel, list: () => list, said: () => messages.join("\n") };
  };
  return { env, workspace, sent, line, fullScreen };
}
const bedrock = (model: string, ...more: string[]) => [
  "--backend",
  "bedrock",
  "--model",
  model,
  ...more,
];
const times = (text: string, part: string): number => text.split(part).length - 1;
describe("what a Bedrock chat sends again", { timeout: 60_000 }, () => {
  const surfaces = {
    "line mode": async (chat: ReturnType<typeof world>, retries: string) =>
      (await chat.line(bedrock(MODEL, "--max-retries", retries))).out,
    "--json": async (chat: ReturnType<typeof world>, retries: string) =>
      (await chat.line(bedrock(MODEL, "--max-retries", retries, "--json"))).out,
    "full screen": async (chat: ReturnType<typeof world>, retries: string) => {
      const screen = await chat.fullScreen(bedrock(MODEL, "--max-retries", retries));
      await screen.turn("hello");
      return screen.said();
    },
  };
  for (const [surface, ask] of Object.entries(surfaces)) {
    for (const reply of [500, "end after start", "drop after start"] as const) {
      it(`${surface}: ${reply} is sent again once with --max-retries 1`, async () => {
        const failing = world(reply);
        await ask(failing, "1");
        expect(failing.sent).toEqual([MODEL, MODEL]);
        const recovering = world(reply, "whole");
        expect(await ask(recovering, "1")).toContain("All of it.");
        expect(recovering.sent).toEqual([MODEL, MODEL]);
      });
    }
    for (const reply of ["end after text", "drop after text", "drop after stop"] as const) {
      if (surface === "full screen" && reply === "drop after text") continue; // replaced once: the test below
      it(`${surface}: ${reply} is sent once, whatever the retry count`, async () => {
        const chat = world(reply, "whole");
        const shown = await ask(chat, "2");
        expect(chat.sent).toEqual([MODEL]);
        expect(shown).not.toContain("All of it.");
      });
    }
  }
  it("full screen: an answer that drops after some text is replaced by one new answer", async () => {
    const chat = world("drop after text", "whole");
    const screen = await chat.fullScreen(bedrock(MODEL, "--max-retries", "2"));
    await screen.turn("hello");
    expect(screen.said()).toContain("All of it.");
    expect(chat.sent).toEqual([MODEL, MODEL]);
  });
  it("the backend adds no resend of its own with --max-retries 0", async () => {
    const chat = world(500);
    const args = bedrock(MODEL, "--max-retries", "0");
    const backend = await resolveChatBackend({ env: chat.env, workspace: chat.workspace }, args, {
      chatTurns: true,
    });
    if (!backend.ok) throw new Error(backend.message);
    const request = {
      agent: { id: "a", name: "a", model: MODEL, instructions: "Answer." },
      messages: [{ role: "user" as const, content: "hello" }],
      tools: [],
      modalities: ["text" as const],
    };
    await expect(backend.provider.generate(request)).rejects.toThrow("500");
    expect(chat.sent).toEqual([MODEL]);
  });
  it("line mode shows the part of a cut answer once", async () => {
    const chat = world("drop after text");
    const { out } = await chat.line(bedrock(MODEL));
    expect(chat.sent).toEqual([MODEL]);
    expect(times(out, PART)).toBe(1);
  });
});

describe("/model in a Bedrock chat", { timeout: 60_000 }, () => {
  const PRO = "amazon.nova-pro-v1:0";
  const ARN = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0";
  for (const target of [PRO, ARN, "us.anthropic.claude-sonnet-4-5-20250929-v1:0"]) {
    it(`line mode sends the next message to ${target}`, async () => {
      const chat = world("whole");
      const { out } = await chat.line(bedrock(MODEL), [
        "hello\n",
        `/model ${target}\n`,
        "hello\n",
        "/exit\n",
      ]);
      expect(out).not.toContain("not-switchable");
      expect(chat.sent).toEqual([MODEL, target]);
    });
    it(`full screen sends the next message to ${target}`, async () => {
      const chat = world("whole");
      const screen = await chat.fullScreen(bedrock(MODEL));
      await screen.turn("hello");
      expect(await screen.typeModel(target)).toMatchObject({
        ok: true,
        vendor: "bedrock",
        model: target,
      });
      await screen.turn("hello");
      expect(chat.sent).toEqual([MODEL, target]);
    });
  }
  it("full screen lists Bedrock with the model in use, also after a switch to another provider", async () => {
    const chat = world("whole");
    chat.env.OPENAI_API_KEY = ["open", "ai"].join("-");
    const screen = await chat.fullScreen(bedrock(MODEL));
    const row = () => screen.list().filter((option) => option.vendor === "bedrock");
    expect(row()).toEqual([expect.objectContaining({ defaultModel: MODEL, configured: true })]);
    expect(await screen.typeModel("not-a-model")).toMatchObject({ kind: "picker" });
    expect(await screen.typeModel(`bedrock ${PRO}`)).toMatchObject({ ok: true, model: PRO });
    expect(await screen.typeModel("openai")).toMatchObject({ ok: true, vendor: "openai" });
    screen.controller.refreshModelOptions?.();
    expect(row()).toEqual([expect.objectContaining({ defaultModel: PRO })]);
    expect(await screen.typeModel("bedrock")).toMatchObject({ ok: true, model: PRO });
  });
  it("a chat on another provider does not list Bedrock", async () => {
    const screen = await world("whole").fullScreen(["--backend", "echo"]);
    expect(screen.list().some((option) => option.vendor === "bedrock")).toBe(false);
  });
  it("keeps the retry rules and the retry count after a switch", async () => {
    const lineChat = world("whole", 500);
    const lines = ["hello\n", `/model ${PRO}\n`, "hello\n", "/exit\n"];
    await lineChat.line(bedrock(MODEL, "--max-retries", "1"), lines);
    expect(lineChat.sent).toEqual([MODEL, PRO, PRO]);
    const screenChat = world(500);
    const screen = await screenChat.fullScreen(bedrock(MODEL, "--max-retries", "1"));
    await screen.typeModel(PRO);
    await screen.turn("hello");
    expect(screenChat.sent).toEqual([PRO, PRO]);
  });
  it("refuses a model the managed settings deny, on both screens", async () => {
    const chat = world("whole");
    const managed = path.join(chat.env.HOME!, "managed.json");
    writeFileSync(managed, JSON.stringify({ models: { denylist: ["amazon.nova-pro*"] } }));
    setManagedSettingsSystemPathForTests(managed);
    for (const typed of [PRO, `bedrock:${PRO}`])
      await chat.line(bedrock(MODEL), [`/model ${typed}\n`, "hello\n", "/exit\n"]);
    expect(chat.sent).toEqual([MODEL, MODEL]);
    const screen = await chat.fullScreen(bedrock(MODEL));
    expect(await screen.typeModel(PRO)).toMatchObject({ ok: false });
  });
  for (const [own, target] of [
    ["bedrock:claude-sonnet", "bedrock:claude-haiku"],
    ["bedrock:claude-sonnet", "my-other-model"],
    ["bedrock:claude-sonnet", PRO],
  ] as const)
    it(`a chat on an own endpoint with the model ${own} stays there after /model ${target}`, async () => {
      const chat = world("whole");
      chat.env.TEAM_KEY = ["own", "key"].join("-");
      const team = {
        id: "team",
        label: "Team",
        kind: "openai-compatible",
        baseUrl: OWN,
        apiKeyEnv: "TEAM_KEY",
        defaultModel: own,
        models: [own, target],
      };
      writeFileSync(
        path.join(chat.env.OMEGA_HOME!, "providers.json"),
        JSON.stringify({ providers: [team] }),
      );
      const { out } = await chat.line(
        ["--backend", "team"],
        ["my private text\n", `/model ${target}\n`, "hello\n", "/exit\n"],
      );
      expect(chat.sent).toEqual([`${OWN}/chat/completions`, `${OWN}/chat/completions`]);
      expect(out).toContain(`${target} / team`);
    });
  it("line mode keeps a model typed at a terminal for the project, and the next chat starts on it", async () => {
    const chat = world("whole");
    const { out } = await chat.line(bedrock(MODEL), [`/model bedrock:${PRO}\n`, "/exit\n"], true);
    expect(out).toContain("(saved for this project)");
    await chat.line([]);
    expect(chat.sent).toEqual([PRO]);
  });
  it("line mode uses a model from piped input for that run only, and writes nothing", async () => {
    const chat = world("whole");
    const { out } = await chat.line(bedrock(MODEL), [`/model ${PRO}\n`, "hello\n", "/exit\n"]);
    expect(chat.sent).toEqual([PRO]);
    expect(out).toContain("switched");
    expect(out).not.toContain("saved for this project");
    expect(existsSync(path.join(chat.workspace, ".omega", "chat.config.json"))).toBe(false);
  });
  it("line mode keeps nothing for a word that is no Bedrock id, and sends it when bedrock: is in front", async () => {
    const chat = world("whole");
    const typed = ["/model nonsense\n", "/model openai:gpt-4o\n", "hello\n"];
    const { out } = await chat.line(bedrock(MODEL), [...typed, "/exit\n"], true);
    expect(out).toContain('"nonsense" is not a Bedrock model id or ARN');
    expect(out).not.toContain("saved for this project");
    await chat.line(bedrock(MODEL), ["/model bedrock:my-profile\n", "hello\n", "/exit\n"]);
    expect(chat.sent).toEqual([MODEL, "my-profile"]);
  });
  it("the switch itself refuses a model the managed settings deny", async () => {
    const chat = world("whole");
    const managed = path.join(chat.env.HOME!, "managed.json");
    writeFileSync(managed, JSON.stringify({ models: { denylist: ["amazon.nova-pro*"] } }));
    setManagedSettingsSystemPathForTests(managed);
    const io = { env: chat.env };
    expect(await resolveBedrockModel({ model: PRO, io })).toMatchObject({ ok: false });
    expect(await resolveBedrockModel({ model: MODEL, io })).toMatchObject({ ok: true });
  });
  it("starts the next chat on a model saved for the project", async () => {
    const chat = world("whole");
    setProjectChatModelChoice(chat.workspace, "bedrock", PRO);
    await chat.line([]);
    expect(chat.sent).toEqual([PRO]);
  });
});
describe("a Bedrock model named with its backend in front", { timeout: 60_000 }, () => {
  for (const lead of ["bedrock:", "bedrock/", "Bedrock:"]) {
    it(`--backend bedrock --model ${lead}<id> asks Bedrock for <id>`, async () => {
      const chat = world("whole");
      const { out } = await chat.line(bedrock(`${lead}${MODEL}`), [
        "/model --json\n",
        "hello\n",
        `/model ${lead}us.${MODEL}\n`,
        "hello\n",
        "/exit\n",
      ]);
      expect(out).toMatch(/"model":\s*"amazon\.nova-lite-v1:0"/u);
      const screen = await chat.fullScreen(bedrock(`${lead}${MODEL}`));
      expect(screen.list().find((option) => option.vendor === "bedrock")?.defaultModel).toBe(MODEL);
      await screen.turn("hello");
      expect(chat.sent).toEqual([MODEL, `us.${MODEL}`, MODEL]);
    });
  }
  it("a command that runs one agent asks Bedrock for <id> too", async () => {
    const chat = world("whole");
    const args = bedrock(`bedrock:${MODEL}`);
    const backend = await resolveBackendProvider(args, chat.env);
    if (!backend.ok) throw new Error(backend.message);
    expect(backend.provider.id).toBe(`bedrock:${MODEL}`);
  });
  it.each(["bedrock:", "bedrock/"])(
    "--model %s<id> alone says which flags start it",
    async (lead) => {
      const chat = world("whole");
      const { code, out } = await chat.line(["--model", `${lead}${MODEL}`]);
      expect(code).not.toBe(0);
      expect(out).toContain(`--backend bedrock --model ${MODEL}`);
      expect(out).not.toContain("<vendor>");
      expect(chat.sent).toEqual([]);
    },
  );
  it("refuses a denied model whichever way it is named", async () => {
    const chat = world("whole");
    const managed = path.join(chat.env.HOME!, "managed.json");
    writeFileSync(managed, JSON.stringify({ models: { denylist: [MODEL] } }));
    setManagedSettingsSystemPathForTests(managed);
    for (const lead of ["", "bedrock:", "bedrock/"]) {
      expect((await chat.line(bedrock(`${lead}${MODEL}`))).code).not.toBe(0);
      expect(await resolveBackendProvider(bedrock(`${lead}${MODEL}`), chat.env)).toMatchObject({
        ok: false,
      });
    }
    expect(chat.sent).toEqual([]);
  });
});
describe("coreRouteModelId", () => {
  it.each([
    ["cohere", "cohere:command-a", "command-a"],
    ["cohere", "cohere/command-a", "cohere/command-a"],
    ["bedrock", "bedrock:bedrock:x", "bedrock:x"],
    ["bedrock", "bedrock:", "bedrock:"],
    ["bedrock", MODEL, MODEL],
    [
      "bedrock",
      "arn:aws:bedrock:us-east-1:123456789012:x/y",
      "arn:aws:bedrock:us-east-1:123456789012:x/y",
    ],
    ["watsonx", "ibm/granite-4", "ibm/granite-4"],
  ])("--backend %s --model %s is %s", (backend, model, id) => {
    expect(coreRouteModelId(backend, model)).toBe(id);
  });
});
