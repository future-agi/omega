// The finish gate in a real one-shot chat: a scripted provider, a temporary workspace and home, no network.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-finish-gate-"));
  dirs.push(dir);
  return dir;
};

const call = (name: string, args: Record<string, string>): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `${name}-1`, name, arguments: args }],
});
const change = call("file_write", { path: "app.mjs", content: "process.exit(1);\n" });
const check = call("shell", { command: "node --test app.test.mjs" });
const done: ModelResponse = { content: "Done." };

/** Plays `script` for the agent's own requests, then "Done.", and returns the last request's gate reminders. */
async function reminders(
  script: readonly ModelResponse[],
  env: NodeJS.ProcessEnv,
  config: object = {},
) {
  const [home, workspace] = [folder(), folder()];
  writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
  writeFileSync(
    path.join(workspace, "app.test.mjs"),
    'import test from "node:test";\ntest("app", () => { throw new Error("broken"); });\n',
  );
  const fullEnv = { PATH: process.env.PATH, OMEGA_HOME: home, ...env };
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "finish-gate",
    env: fullEnv,
  });
  const own: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fixture-finish-gate",
    supports: ["text"],
    async generate(request) {
      if (!request.tools.some((tool) => tool.name === "shell")) return { content: "ok" };
      own.push(request);
      return script[own.length - 1] ?? done;
    },
  };
  const code = await chatCommand(
    ["--json", "--model", provider.id, "--session", "finish-gate", "fix it"],
    {
      stdout: { write: () => true },
      isTty: false,
      env: fullEnv,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      confirm: async () => true,
    },
  );
  expect(code).toBe(0);
  return own
    .at(-1)!
    .messages.map((message) => String(message.content))
    .filter((text) => text.startsWith("[FINISH CHECK]"));
}

describe("omega chat's finish gate", () => {
  // The strict verify gate asks first; the check then fails again, and the finish gate names it once.
  const script = [change, check, done, check, done];

  it("names the check that still fails, once", async () => {
    const sent = await reminders(script, {});
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("`node --test app.test.mjs`");
  }, 20_000);

  it("sends nothing when the environment or the config turns it off", async () => {
    expect(await reminders(script, { OMEGA_FINISH_GATE: "off" })).toEqual([]);
    expect(await reminders(script, {}, { finishGate: "off" })).toEqual([]);
  }, 20_000);

  it("sends nothing in a turn that only reads", async () => {
    expect(
      await reminders([call("shell", { command: "cat app.test.mjs" }), done], {
        OMEGA_FINISH_GATE: "on",
      }),
    ).toEqual([]);
  }, 20_000);
});
