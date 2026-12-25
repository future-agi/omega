import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AcpAgentBackend, AcpPromptContext } from "@omega/agent-server/acp";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { acpCommand } from "./ide-command.js";

const started = vi.hoisted(() => ({ backend: undefined as AcpAgentBackend | undefined }));
vi.mock("@omega/agent-server/acp", async (original) => ({
  ...(await original<typeof import("@omega/agent-server/acp")>()),
  startStdioAcpServer: (options: { backend: AcpAgentBackend }) => {
    started.backend = options.backend;
    queueMicrotask(() => process.stdin.emit("end"));
  },
}));
const root = mkdtempSync(path.join(tmpdir(), "omega-acp-default-"));
const rules = path.join(root, "managed-settings.json");
setManagedSettingsSystemPathForTests(rules);
afterAll(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

vi.setConfig({ testTimeout: 60_000 }); // the first prompt loads the editor server

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** One prompt to `omega acp` where OpenAI has none of the models: the models asked for (with their effort), the log and the error. */
async function prompt(allowlist?: string[], env: Record<string, string> = {}, now = "2026-12-23") {
  writeFileSync(rules, allowlist ? JSON.stringify({ models: { allowlist } }) : "not JSON");
  vi.useRealTimers(); // a second useFakeTimers keeps the first date
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${now}T12:00:00Z`) });
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string; reasoning_effort?: string };
    asked.push(body.reasoning_effort ? `${body.model} ${body.reasoning_effort}` : body.model);
    const error = { code: "model_not_found", type: "invalid_request_error", message: "No." };
    return Response.json({ error }, { status: 404 });
  });
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const vars = { OMEGA_HOME: "/nonexistent/omega-acp", OPENAI_API_KEY: "test-key", ...env };
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  expect(await acpCommand([])).toBe(0);
  const error = await send();
  return { asked, error, log: log.mock.calls.map(([line]) => String(line)) };
}

/** One more prompt to the server that runs: the error it ends with. */
function send(): Promise<string> {
  return started
    .backend!.runPrompt({
      session: { sessionId: "s", cwd: "/", mode: "code", mcpServers: [], history: [] },
      prompt: [{ type: "text", text: "hi" }],
      signal: new AbortController().signal,
      emitUpdate: () => {},
    } as unknown as AcpPromptContext)
    .then(
      () => "",
      (reason: Error) => reason.message,
    );
}

it.each(["on", "off"])(
  "omega acp keeps to the rules with OMEGA_MODEL_RETRY=%s",
  async (OMEGA_MODEL_RETRY) => {
    // OpenAI has neither model for this account.
    const luna = await prompt(["gpt-6-luna"], { OMEGA_MODEL_RETRY });
    expect(luna.asked).toEqual(["gpt-6-luna"]);
    const old = await prompt(["gpt-4o-mini"], { OMEGA_MODEL_RETRY });
    expect(old.asked).toEqual(["gpt-4o-mini"]);
    expect(old.log.join("")).toContain("using openai:gpt-4o-mini, the default before it.");
    // A rule for the vendor allows both.
    expect((await prompt(["openai:*"], { OMEGA_MODEL_RETRY })).asked).toEqual([
      "gpt-6-luna",
      "gpt-4o-mini",
    ]);
  },
);
