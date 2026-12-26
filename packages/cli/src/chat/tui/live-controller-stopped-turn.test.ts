/** A turn stopped while its command runs, through the real live controller and a real shell: the command has its time to clean up. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import {
  collector,
  createGitTestWorkspace,
  registerSettleCleanup,
  runSettleCleanups,
  systemText,
} from "./settle-fixture.test-helper.js";
import type { ChatTuiController } from "./types.js";

afterEach(runSettleCleanups);

/** Breaks a file, and puts it back 0.8 s after SIGTERM. A second SIGTERM would end that. */
const WORK = `cleanup() { trap - TERM; sleep 0.8; echo whole > state.txt; exit 1; }
trap cleanup TERM
echo broken > state.txt
for i in $(seq 300); do sleep 0.1; done
`;

/** Ignores SIGTERM, under a shell that does not: the shell is gone at once and leaves it behind. */
const HOLD = `trap '' TERM
echo $$ > hold.pid
echo broken > state.txt
while :; do sleep 0.1; done
`;

/** The first turn runs `command`. The next one asks for `then`, and every later request gets an answer. */
class CommandProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private readonly calls: ToolCall[];
  constructor(command: string, then: ToolCall) {
    this.calls = [
      { id: "call-1", name: "shell" as ToolCall["name"], arguments: { command } },
      then,
    ];
  }
  private response(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    const call = this.calls[0];
    if (call === undefined || !request.tools.some((tool) => tool.name === call.name))
      return { content: "ok" };
    this.calls.shift();
    return { content: "", toolCalls: [call] };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.response(request);
  }
}

/** A chat in the middle of `command`. */
async function chatInCommand(command: string): Promise<{
  readonly controller: ChatTuiController;
  state(): Promise<string>;
  holdPid(): Promise<number>;
}> {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-stopped-turn-");
  const omegaHome = await mkdtemp(path.join(tmpdir(), "omega-tui-stopped-turn-home-"));
  vi.stubEnv("OMEGA_HOME", omegaHome);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(omegaHome, "brain"));
  await writeFile(path.join(workspaceRoot, "work.sh"), WORK);
  await writeFile(path.join(workspaceRoot, "hold.sh"), HOLD);
  await writeFile(path.join(workspaceRoot, "state.txt"), "whole\n");
  const controller = createLiveTuiController({
    io: {
      provider: new CommandProvider(command, {
        id: "write-1",
        name: "file_write" as ToolCall["name"],
        arguments: { path: "state.txt", content: "new\n" },
      }),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: workspaceRoot,
    },
    args: [
      "--model",
      "fixture",
      "--dangerously-allow-all-tools",
      "--trust-directory",
      "trusted",
    ].concat(["--max-retries", "0", "--no-society-auto"]),
    workspaceRoot,
  });
  registerSettleCleanup(async () => {
    await controller.shutdown?.();
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(omegaHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const c = collector();
  c.handlers.onApproval = (request) => {
    controller.resolveApproval(request.id, "once");
  };
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  controller.submit("do the work");
  const read = async (name: string): Promise<string> =>
    (await readFile(path.join(workspaceRoot, name), "utf8")).trim();
  await vi.waitFor(
    async () => expect(await read("state.txt"), systemText(c.messages)).toBe("broken"),
    { timeout: 30_000 },
  );
  return {
    controller,
    state: () => read("state.txt"),
    holdPid: async () => Number(await read("hold.pid")),
  };
}

const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === "win32")("a turn stopped while its command runs", () => {
  for (const command of ["exec bash work.sh", "bash work.sh; echo after"])
    for (const confinement of ["off", "auto"])
      it(`lets the command put its file back: ${command}, confinement ${confinement}`, async () => {
        vi.stubEnv("OMEGA_SHELL_CONFINEMENT", confinement);
        const { controller, state } = await chatInCommand(command);
        controller.interrupt();
        await vi.waitFor(async () => expect(await state()).toBe("whole"), { timeout: 3_000 });
      }, 90_000);

  it("writes a file for the next message after the stopped command has put it back, not before", async () => {
    const { controller, state } = await chatInCommand("bash work.sh");
    controller.interrupt();
    controller.submit("write the new text");
    await vi.waitFor(async () => expect(await state()).toBe("new"), { timeout: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await state()).toBe("new");
  }, 90_000);

  it("keeps the command's time when the chat closes, without confinement too", async () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off");
    const { controller, state } = await chatInCommand("bash work.sh; echo after");
    controller.stop();
    expect(controller.exitLimitMs!()).toBe(3_000);
    await controller.shutdown!();
    expect(await state()).toBe("whole");
    expect(controller.exitLimitMs!()).not.toBe(3_000);
  }, 90_000);

  it("has ended a command that ignores SIGTERM when it is closed", async () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off");
    const { controller, holdPid } = await chatInCommand("bash hold.sh; echo after");
    const pid = await holdPid();
    expect(isAlive(pid)).toBe(true);
    controller.stop();
    await controller.shutdown!();
    expect(isAlive(pid)).toBe(false);
  }, 90_000);
});
