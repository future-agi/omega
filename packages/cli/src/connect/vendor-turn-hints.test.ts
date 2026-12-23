import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentSpec,
  type Message,
  type ModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createEmbodimentProfile,
  defineTool,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCustomProviderBackend } from "../chat/custom-providers/resolve.js";
import { createGatewayChatProvider } from "../chat/gateway-billed-cost.js";
import { ChatTurnPrompts, keepsOneSystemPrompt } from "../chat/stable-prompt.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { resolveConnectBackend } from "./backend.js";
import { RedactedSecret } from "./redacted-secret.js";
import type { ConnectVendor } from "./store.js";
import { vendorTurnHintOptions } from "./vendor-turn-hints.js";

type Wire = { readonly role: string; readonly content: unknown };

const TURNS = 10;
/** Each turn asks for a tool twice and is then answered. */
const REQUESTS_PER_TURN = 3;

const homes: string[] = [];
afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

const look = defineTool({
  name: "look",
  description: "Looks at something.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    return { ok: true, value: "seen" };
  },
});

/** The role orders a strict server takes: one system message first, then turns in which only a call has a tool result. */
const NEXT: Readonly<Record<string, readonly string[]>> = {
  start: ["system"],
  system: ["user"],
  user: ["assistant"],
  assistant: ["user", "tool"],
  tool: ["assistant", "tool"],
};

function refusal(messages: readonly Wire[]): string | undefined {
  let previous = "start";
  for (const { role } of messages) {
    if (!NEXT[previous]!.includes(role))
      return `Unexpected role '${role}' after role '${previous}'`;
    previous = role;
  }
  return undefined;
}

/** A server that refuses any other order of roles with 400, as Mistral's API and many chat templates do. */
function strictServer(
  bodies: Wire[][],
  replies: readonly ("tool" | "nothing" | "answer")[] = ["tool", "tool", "answer"],
): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Wire[]; stream?: boolean };
    const refused = refusal(body.messages);
    bodies.push(body.messages);
    if (refused !== undefined) {
      return Response.json({ error: { message: refused, code: 400 } }, { status: 400 });
    }
    const reply = replies[(bodies.length - 1) % replies.length]!;
    const id = `call_${bodies.length}`;
    const message =
      reply !== "tool"
        ? {
            role: "assistant",
            content: reply === "answer" ? `Answer ${bodies.length / replies.length}.` : "",
          }
        : {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name: "look", arguments: JSON.stringify({ q: id }) },
              },
            ],
          };
    const finish_reason = reply === "tool" ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    if (body.stream !== true) {
      return Response.json({ id, choices: [{ index: 0, message, finish_reason }], usage });
    }
    const chunk = { id, choices: [{ index: 0, delta: message, finish_reason }], usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

function newHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-vendor-hints-"));
  homes.push(home);
  return home;
}

const key =
  (vendor: ConnectVendor, variable: string, model: string) =>
  async (fetch: typeof globalThis.fetch): Promise<ModelProvider> => {
    const home = newHome();
    const env = { HOME: home, OMEGA_HOME: home, [variable]: "fake-key" };
    const resolved = await resolveConnectBackend({ vendor, model, env, fetch });
    if (!resolved.ok) throw new Error(resolved.reason);
    return resolved.provider;
  };

const ROUTES: Readonly<Record<string, (fetch: typeof globalThis.fetch) => Promise<ModelProvider>>> =
  {
    OpenRouter: key("openrouter", "OPENROUTER_API_KEY", "openai/gpt-6-luna"),
    "a Mistral model on OpenRouter": key(
      "openrouter",
      "OPENROUTER_API_KEY",
      "mistralai/devstral-2512",
    ),
    DeepSeek: key("deepseek", "DEEPSEEK_API_KEY", "deepseek-chat"),
    Google: key("google", "GEMINI_API_KEY", "gemini-3.5-flash-lite"),
    xAI: key("xai", "XAI_API_KEY", "grok-4.5"),
    Mistral: key("mistral", "MISTRAL_API_KEY", "devstral-latest"),
    "an account of omega providers add": async (fetch) => {
      const store = new OmegaProviderStore({ dir: newHome(), env: {} });
      await store.addAccount({
        providerId: "openrouter",
        label: "work",
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret("fake-key", "t") },
      });
      const resolved = await resolveModelSelection({
        selection: { ref: { providerId: "openrouter", modelId: "openai/gpt-6-luna" } },
        store,
        env: {},
        fetch,
      });
      if (!resolved.ok) throw new Error(resolved.message);
      return resolved.provider;
    },
    "a gateway": async (fetch) =>
      createGatewayChatProvider(
        { OMEGA_MODEL_BASE_URL: "http://gateway.test/v1", OMEGA_MODEL_API_KEY: "fake-key" },
        "mistral-large",
        { fetch },
      ),
    "a provider at an address of one's own": async (fetch) => {
      const resolved = await resolveCustomProviderBackend({
        vendor: "local",
        env: { HOME: newHome(), LOCAL_KEY: "fake-key" },
        read: () =>
          JSON.stringify({
            providers: [
              {
                id: "local",
                label: "Local",
                kind: "openai-compatible",
                baseUrl: "http://local.test/v1",
                apiKeyEnv: "LOCAL_KEY",
                defaultModel: "devstral",
              },
            ],
          }),
        fetch,
      });
      if (!resolved.ok) throw new Error(resolved.reason);
      return resolved.provider;
    },
  };

describe("a chat on a Chat Completions route that keeps one system prompt", () => {
  it.each(Object.keys(ROUTES))(
    "%s: a strict server answers every turn, with the prompt sent first and the turn's text in the turn",
    async (name) => {
      const bodies: Wire[][] = [];
      const provider = await ROUTES[name]!(strictServer(bodies));
      expect(keepsOneSystemPrompt(provider)).toBe(true);
      const tools = new ToolRegistry();
      tools.register(look);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools,
        compactTurnHints: true,
        embodiment: createEmbodimentProfile({ enabled: true, memory: {} })!,
      });
      const prompts = new ChatTurnPrompts();
      const history: Message[] = [];
      for (let turn = 1; turn <= TURNS; turn += 1) {
        const typed = `Question ${turn}?`;
        const spec: AgentSpec = {
          id: "a",
          name: "A",
          instructions: "Answer.",
          model: provider.id,
          tools: ["look"],
        };
        const note = `Earlier work: ${turn}.`;
        const next = prompts.next({ spec, note, keep: true, historyLength: history.length });
        expect(next.turnContext).toBe(note);
        const out = await runtime.run(
          next.spec,
          { input: typed, history: [...history] },
          { turnContext: next.turnContext! },
        );
        expect(out.content).toBe(`Answer ${turn}.`);
        // The run's input stays what was typed; the turn's own text is only in what the vendor reads.
        expect(out.messages.filter(({ role }) => role === "user").at(-1)?.content).toBe(typed);
        history.push(
          { role: "user", content: typed },
          { role: "assistant", content: out.content as string },
        );
      }

      expect(bodies).toHaveLength(TURNS * REQUESTS_PER_TURN);
      expect(bodies.map(refusal).filter((reason) => reason !== undefined)).toEqual([]);
      for (const [index, messages] of bodies.entries()) {
        expect(messages[0]).toEqual(bodies[0]![0]);
        const earlier = bodies[index - 1];
        if (index % REQUESTS_PER_TURN !== 0) {
          expect(messages.slice(0, earlier!.length)).toEqual(earlier);
        }
      }
      const last = JSON.stringify(bodies.at(-1));
      expect(last).toContain(`Earlier work: ${TURNS}.`);
      expect(last).not.toContain(`Earlier work: ${TURNS - 1}.`);
      // The runtime's own hints between two steps are there too, at the end of a tool's result.
      const results = bodies.flat().filter(({ role }) => role === "tool");
      expect(results.some(({ content }) => String(content).includes("<system-reminder>"))).toBe(
        true,
      );
    },
  );

  it.each(Object.keys(ROUTES))(
    "%s: a strict server also takes the second try after a reply with nothing in it",
    async (name) => {
      const asked = ["system", "user"];
      const looked = [...asked, "assistant", "tool"];
      for (const [replies, roles] of [
        [
          ["nothing", "answer"],
          [asked, asked],
        ],
        [
          ["tool", "nothing", "answer"],
          // Google's last request has the tool's result written out as text in the question.
          [asked, looked, name === "Google" ? asked : looked],
        ],
      ] as const) {
        const bodies: Wire[][] = [];
        const provider = await ROUTES[name]!(strictServer(bodies, replies));
        const tools = new ToolRegistry();
        tools.register(look);
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider),
          tools,
          compactTurnHints: true,
          embodiment: createEmbodimentProfile({ enabled: true, memory: {} })!,
        });
        const out = await runtime.run(
          { id: "a", name: "A", instructions: "Answer.", model: provider.id, tools: ["look"] },
          { input: "Question?" },
          { turnContext: "Earlier work." },
        );
        expect(out.content).toBe("Answer 1.");
        expect(bodies.map((messages) => messages.map(({ role }) => role))).toEqual(roles);
        expect(JSON.stringify(bodies.at(-1))).toContain("Your previous reply was empty.");
        expect(out.messages.find(({ role }) => role === "user")?.content).toBe("Question?");
      }
    },
  );

  it.each(Object.keys(ROUTES))(
    "%s: a strict server also takes /compact, the turn after it and a saved plan",
    async (name) => {
      const answered: Message = { role: "assistant", content: "Kept answer." };
      const user = (content: string): Message => ({ role: "user", content });
      for (const [history, input, roles] of [
        // What /compact sends: the transcript, then the request for a summary.
        [[user("Older turns.")], "Summarize.", ["system", "user"]],
        [
          [user("A summary."), user("Kept question?"), answered],
          "Next?",
          ["system", "user", "assistant", "user"],
        ],
        [[user("A summary.")], "Next?", ["system", "user"]],
        [
          [user("Kept question?"), answered, user("The saved plan.")],
          "Next?",
          ["system", "user", "assistant", "user"],
        ],
      ] as const) {
        const bodies: Wire[][] = [];
        const provider = await ROUTES[name]!(strictServer(bodies, ["answer"]));
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider),
          tools: new ToolRegistry(),
          compactTurnHints: true,
        });
        const out = await runtime.run(
          { id: "a", name: "A", instructions: "Answer.", model: provider.id },
          { input, history: [...history] },
          { turnContext: "Earlier work." },
        );
        expect(out.content).toBe("Answer 1.");
        expect(bodies.map((messages) => messages.map(({ role }) => role))).toEqual([roles]);
        const sent = JSON.stringify(bodies[0]);
        for (const { content } of history) expect(sent).toContain(content);
        expect(String(bodies[0]!.at(-1)!.content)).toContain(input);
      }
    },
  );

  it("leaves every other vendor's requests as they were", () => {
    for (const vendor of ["groq", "ollama"]) {
      expect(vendorTurnHintOptions(vendor)).toEqual({});
    }
  });
});
