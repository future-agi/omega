import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { type AccessEnd, accessChoices, onlyWayOn } from "./ended-access.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

vi.mock("./unnamed-model.js", async (original) => ({
  ...(await original<typeof import("./unnamed-model.js")>()),
  personAtTerminal: (io: { readonly isTty?: boolean }) => io.isTty === true,
}));

let home: string;
let env: NodeJS.ProcessEnv;
const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-key-dead-end-"));
  mkdirSync(path.join(home, "work"));
  mkdirSync(path.join(home, ".omega"), { mode: 0o700 });
  env = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
  };
});
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

describe("the way on when nothing can be chosen", () => {
  const way = (
    vendor: string,
    source: "env" | "key-file" | "store",
    why: AccessEnd = "refused",
    others: Parameters<typeof accessChoices>[2] = [],
  ) => {
    const ended = { vendor, why, sentence: "", short: "" };
    const sent = { vendor, source, authMode: "apiKey" } as const;
    return onlyWayOn(ended, sent, accessChoices(ended, sent, others, env), env);
  };

  it("names the variable of every provider whose key comes from one", () => {
    for (const vendor of Object.keys(VENDOR_PROFILES) as ConnectVendor[]) {
      const { apiKeyEnv, keyless } = VENDOR_PROFILES[vendor];
      if (keyless === true || apiKeyEnv === undefined || vendor === "vertex") continue;
      env[apiKeyEnv] = "fixture-key";
      // Claude and ChatGPT have an account to sign in with, which goes before the key.
      const hasAccount = vendor === "anthropic" || vendor.startsWith("openai");
      expect(way(vendor, "env"), vendor).toBe(
        hasAccount ? undefined : `Put another key in ${apiKeyEnv} and start Omega again.`,
      );
      delete env[apiKeyEnv];
    }
  });

  it("names the file, and the variable of a provider that the person added", () => {
    const file = path.join(home, ".omega", "groq.key");
    writeFileSync(file, "fixture-key\n", { mode: 0o600 });
    expect(way("groq", "key-file")).toBe(`Put another key in ${file} and start Omega again.`);
    const mine = {
      id: "mine",
      label: "Mine",
      kind: "openai-compatible",
      baseUrl: "https://models.example.test/v1",
      apiKeyEnv: "MINE_KEY",
      defaultModel: "m1",
    };
    writeFileSync(
      path.join(home, ".omega", "providers.json"),
      JSON.stringify({ version: 1, providers: [mine] }),
      { mode: 0o600 },
    );
    env.MINE_KEY = "fixture-key";
    expect(way("mine", "env")).toBe("Put another key in MINE_KEY and start Omega again.");
  });

  it("speaks of credit, and says nothing while there is something to choose", () => {
    env.GEMINI_API_KEY = "fixture-key";
    expect(way("google", "env", "no credit")).toBe(
      "Add credit there, or put another key in GEMINI_API_KEY and start Omega again.",
    );
    expect(way("google", "store")).toBeUndefined(); // another key can be typed
    env.GROQ_API_KEY = "fixture-key";
    const groq = { vendor: "groq", defaultModel: "openai/gpt-oss-120b", configured: true };
    expect(way("google", "env", "refused", [groq])).toBeUndefined();
  });
});

const refuseKey = () => {
  const error = { code: 400, message: "API key not valid. Please pass a valid API key." };
  const details = [{ reason: "API_KEY_INVALID" }];
  const asked: string[] = [];
  const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST" && String(init.body).includes("message one"))
      asked.push(new URL(String(input instanceof Request ? input.url : input)).hostname);
    return Response.json([{ error: { ...error, status: "INVALID_ARGUMENT", details } }], {
      status: 400,
    });
  }) as typeof fetch;
  vi.stubGlobal("fetch", stub);
  return { stub, asked };
};
const WORDS =
  "Google does not accept the key in GEMINI_API_KEY. Put another key in GEMINI_API_KEY and start Omega again. Your message is back in the input.";

it("the line chat names the variable and asks nothing, so a number is a message again", async () => {
  env.GEMINI_API_KEY = "fixture-google";
  const { asked } = refuseKey();
  const out: string[] = [];
  const lines = ["message one", "1", "/exit"];
  await chatCommand(["--no-tui", "--trust-directory", "trusted", "--backend", "google"], {
    isTty: true,
    workspace: path.join(home, "work"),
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    env,
    sleep: async () => {},
    stdout: { write: (text: string) => (out.push(text), true) } as never,
    stdin: {
      async *[Symbol.asyncIterator]() {
        for (const line of lines) yield `${line}\n`;
      },
    } as never,
  });
  expect(out.join("")).toContain(`  ${WORDS}\n`);
  expect(out.join("")).not.toMatch(/Type a number|Not now/u);
  expect(asked).toHaveLength(2); // "1" was sent as well
}, 60_000);

it("the full screen says the same, opens no card and gives the message back", async () => {
  env.GEMINI_API_KEY = "fixture-google";
  const { stub, asked } = refuseKey();
  const live = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: home, env, fetch: stub },
    args: ["--backend", "google", "--no-society-auto", "--max-retries", "0"],
    workspaceRoot: home,
  });
  cleanups.push(async () => await (live.shutdown?.() ?? Promise.resolve(live.stop())));
  const [messages, returned, questions]: [string[], string[], unknown[]] = [[], [], []];
  const handlers: TuiEventHandlers = {
    onMessage: ({ text, verboseOnly }) => {
      if (verboseOnly !== true) messages.push(text);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: (request) => live.resolveApproval(request.id, "deny"),
    onModelOptions: () => {},
    onAccessQuestion: (question) => {
      if (question !== undefined) questions.push(question);
    },
    onTextReturned: (text) => returned.push(text),
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  live.submit("message one");
  await vi.waitFor(() => expect(messages).toContain(WORDS), { timeout: 30_000 });
  expect(returned).toEqual(["message one"]);
  expect(questions).toEqual([]);
  expect(asked).toEqual(["generativelanguage.googleapis.com"]);
}, 90_000);
