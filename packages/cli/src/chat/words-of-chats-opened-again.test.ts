/**
 * A chat that was held on a model of this computer and is opened again at a provider: what its helpers found goes along only when the
 * person typed that provider or its model. In a file of its own: each case loads the chat anew, as another program.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { startFakeOpenAIServer } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TuiStatus } from "./tui/types.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-opened-again-"));
  await mkdir(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** How the saved chat "opened-again" is opened. */
function startOf(backend: "ollama" | "openai", here: string, there: string) {
  const env = {
    ...process.env,
    OLLAMA_HOST: here,
    OPENAI_BASE_URL: there,
    OPENAI_API_KEY: "sk-test",
    OMEGA_TELEMETRY: "0",
  };
  const args = [
    "--backend",
    backend,
    "--model",
    backend === "ollama" ? "qwen3:4b" : "gpt-5-mini",
    "--session",
    "opened-again",
    "--project",
    "garden",
    "--no-onboarding",
  ];
  return { env, args };
}

/** The chat in the line chat, with the lines `first`, then `last` once it has said `until`. */
async function lineChat(
  { env, args }: ReturnType<typeof startOf>,
  first: readonly string[],
  until: RegExp,
  last: readonly string[],
) {
  const said: string[] = [];
  const out = { write: (text: string) => said.push(text) > 0 };
  async function* lines() {
    yield* first;
    await vi.waitFor(() => expect(said.join("")).toMatch(until), { timeout: 20_000 });
    yield* last;
  }
  const { chatCommand } = await import("../chat-command.js");
  await chatCommand(args, {
    ...{ stdout: out, stderr: out, isTty: false, env, workspace: root },
    stdin: Readable.from(lines()),
  });
}

/** The same in a window of the full screen; `ask` sends a line and waits for the end of its turn. */
async function openWindow({ env, args }: ReturnType<typeof startOf>) {
  const [status, said]: [Partial<TuiStatus>[], string[]] = [[], []];
  const nothing = () => undefined;
  const { createLiveTuiController } = await import("./tui/live-controller.js");
  const controller = createLiveTuiController({
    io: { env, workspace: root },
    args,
    workspaceRoot: root,
  });
  await controller.start({
    onStatus: (next) => status.push(next),
    onMessage: ({ text }) => void said.push(text),
    onApproval: (request) => void controller.resolveApproval(request.id, "once"),
    ...{
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onModelOptions: nothing,
    },
    ...{ onSocietyTree: nothing, onExit: nothing, onAccessQuestion: nothing },
  });
  const settled = () => status.filter((one) => one.settledTurn === true).length;
  return {
    ...{ controller, said },
    ask: async (line: string) => {
      const before = settled();
      controller.submit(line);
      await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), { timeout: 20_000 });
    },
    close: async () => void (await controller.shutdown?.()),
  };
}

type Body = { readonly messages: readonly { readonly role: string }[] };

describe.each(["full screen", "line chat"])("in the %s", (kind) => {
  it.each([
    ["--backend", ["--backend", "openai"], true],
    ["--model", ["--model", "openai/gpt-5-mini"], true],
    ["neither", ["--session", "opened-again"], false],
  ])(
    "the person typed %s",
    async (_name, typed, goesAlong) => {
      const here = await startFakeOpenAIServer({
        turns: Array(20).fill((body: Body) => ({
          content: JSON.stringify(body.messages).includes("sort the bulbs")
            ? "Sorted: thornbill."
            : "It is done.",
        })),
      });
      const there = await startFakeOpenAIServer({
        turns: Array(20).fill((body: Body) =>
          body.messages.at(-1)?.role === "tool"
            ? { content: "That is all." }
            : {
                toolCalls: [
                  { id: "c1", name: "inspect_background_tasks", arguments: { id: "bg-1" } },
                ],
              },
        ),
      });
      try {
        const begun = startOf("ollama", here.baseUrl, there.baseUrl);
        const [hello, helper] = ["Hello, please look after the tulips.", "/bg sort the bulbs"];
        const isSorted = /Your next message takes the result/u;
        if (kind === "line chat") await lineChat(begun, [hello, helper], isSorted, ["/exit"]);
        else {
          const window = await openWindow(begun);
          await window.ask(hello);
          window.controller.dispatchSlash!(helper);
          await vi.waitFor(() => expect(window.said.join("\n")).toMatch(isSorted), {
            timeout: 20_000,
          });
          await window.close();
        }
        // The next program notes what was typed, and then fills in the rest: its chat has a provider and a model among its arguments.
        vi.resetModules();
        (await import("./kept-backend.js")).startedWithArgs(typed);
        const goesOn = startOf("openai", here.baseUrl, there.baseUrl);
        const question = "What did the helper find?";
        if (kind === "line chat") await lineChat(goesOn, [question], /That is all/u, ["/exit"]);
        else {
          const again = await openWindow(goesOn);
          await again.ask(question);
          await again.close();
        }
        expect(there.requests.length).toBeGreaterThan(1);
        expect(JSON.stringify(there.requests.map(({ body }) => body)).includes("thornbill")).toBe(
          goesAlong,
        );
      } finally {
        await here.close();
        await there.close();
      }
    },
    90_000,
  );
});
