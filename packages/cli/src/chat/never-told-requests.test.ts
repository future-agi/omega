import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";

const TOLD = "my landlord is Mr Okafor and he likes gardens";
const NEVER_TOLD = "when is my birthday?";
/** What core's answer contract asks for; benchmarks read these words. */
const ORDER = /exactly: not in memory/u;

class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === CHAT_AGENT_ID) this.requests.push(request);
    return { content: "Noted." };
  }
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-never-told-"));
  for (const dir of ["home", "brain", "ws"]) mkdirSync(path.join(root, dir));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** The system text of the turn that asked for what nobody told, in a line chat; an earlier chat was told something else. */
async function systemTextOf(isTty: boolean): Promise<string> {
  const provider = new RecordingProvider();
  const memory = new InMemoryMemoryStore();
  for (const said of [TOLD, NEVER_TOLD]) {
    const lines = async function* (): AsyncIterable<string> {
      for (const text of [said, "/exit"]) yield `${text}\n`;
    };
    await chatCommand([], {
      stdout: { write: () => true },
      stdin: lines(),
      isTty,
      color: false,
      workspace: path.join(root, "ws"),
      provider,
      memory,
      sessionStore: new InMemoryDurableRunStore(),
      env: { ...process.env, OMEGA_TELEMETRY: "0" },
    });
  }
  const asked = provider.requests.find(
    (request) =>
      request.messages.filter(({ role }) => role === "user").at(-1)?.content === NEVER_TOLD,
  );
  expect(asked, "the question reached the model").toBeDefined();
  return asked!.messages
    .filter(({ role }) => role === "system")
    .map(({ content }) => (typeof content === "string" ? content : ""))
    .join("\n");
}

it("a person's line chat is not told to answer with the bare words, and still gets its notes; a script is asked as before", async () => {
  const person = await systemTextOf(true);
  expect(person).not.toMatch(ORDER);
  expect(person).toContain("Mr Okafor");
  const script = await systemTextOf(false);
  expect(script).toMatch(ORDER);
  expect(script).toContain("Mr Okafor");
}, 90_000);
