/** The whole chat with a scripted model: a step that the person lets run, and a command in a terminal that the model types into. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createReadRootSandbox } from "../read-root-sandbox.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage } from "./types.js";

type Step = { readonly name: string; readonly arguments: JsonObject } | string;
/** `next` says what the model does after the results it got so far. */
async function chat(
  next: (results: readonly string[]) => Step,
  answer: (card: TuiApprovalRequest) => "once" | "deny",
) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-typed-chat-"));
  const home = mkdtempSync(path.join(tmpdir(), "omega-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  const results: string[] = [];
  const offered: string[][] = [];
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text", "tools"] as never,
    generate: async () => ({ content: "x" }),
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const said = request.messages.filter(({ role }) => role === "tool");
      const isChat = request.tools.some(({ name }) => name === "shell");
      if (!isChat) {
        yield { kind: "model.stream.completed", response: { content: "x" } };
        return;
      }
      offered.push(request.tools.map(({ name }) => name));
      results.splice(0, results.length, ...said.map(({ content }) => JSON.stringify(content)));
      const step = next(results);
      if (typeof step === "string") {
        yield { kind: "model.stream.completed", response: { content: step } };
        return;
      }
      const toolCall = { id: `call-${results.length}`, ...step };
      yield { kind: "model.stream.tool_call", toolCall }; // as every provider tells a call before the answer ends
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
    },
  };
  const messages: TuiMessage[] = [];
  const cards: TuiApprovalRequest[] = [];
  const nothing = (): void => undefined;
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: dir },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: dir,
  });
  const handlers: TuiEventHandlers = {
    onMessage: (message) => void messages.push(message),
    onStatus: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: (card) => {
      cards.push(card);
      void controller.resolveApproval(card.id, answer(card));
    },
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  onTestFinished(async () => {
    await controller.stop();
    vi.unstubAllEnvs();
    for (const folder of [dir, home])
      rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  await controller.start(handlers);
  const row = async (kind: string) =>
    (await controller.listProcessesAsync!()).find(({ id }) => id.startsWith(kind));
  const text = (): string => messages.map((message) => message.text).join("\n");
  return { controller, cards, offered, results, row, text };
}
const jobOf = (result: string | undefined): string =>
  /job_[0-9a-f]{12}/u.exec(result ?? "")?.[0] ?? "";

/** A job takes input only where the system confines its shell (shell-background-jobs.ts in core). */
const isConfined =
  process.platform !== "win32" &&
  createReadRootSandbox({
    primaryRoot: tmpdir(),
    policyOptions: { confineShell: "auto" },
  }).describeConfinement().shell.writeConfinement === "enforced";

describe.skipIf(process.platform === "win32")("commands of the answer", () => {
  it("one that the person lets run gives the answer back at once, and Esc does not reach it", async () => {
    const { controller, row, results, text } = await chat(
      (done) =>
        done.length === 0
          ? { name: "shell", arguments: { command: "echo up; sleep 47" } }
          : "It runs on.",
      () => "once",
    );
    controller.submit("start it");
    const waited = async () =>
      (await controller.listProcessesAsync!()).find(({ holdsChat }) => holdsChat === true);
    await vi.waitFor(async () => expect((await waited())?.label).toContain("sleep 47"), {
      timeout: 30_000,
    });
    controller.letGoProcess!((await waited())!.id);
    await vi.waitFor(() => expect(text()).toContain("It runs on."), { timeout: 15_000 });
    expect(text()).toContain("`echo up; sleep 47` runs on beside the chat.");
    expect(results[0]).toContain("movedToBackground");
    controller.interrupt();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const job = (await row("job_"))!;
    expect(job).toMatchObject({ status: "running", label: "echo up; sleep 47" });
    expect(await waited()).toBeUndefined(); // not offered a second time
    expect(
      (await controller.listProcessesAsync!()).filter(({ label }) => label.includes("sleep 47")),
    ).toHaveLength(1);
    expect(await controller.killProcess!(job.id)).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await row("job_"))?.status).not.toBe("running"), {
      timeout: 10_000,
    });
  }, 90_000);

  it.runIf(isConfined)(
    "the model types into a terminal after a yes to the text",
    async () => {
      const command = "printf 'name? '; read n; echo \"hello $n\"; sleep 47";
      const { controller, cards, offered, results, text } = await chat(
        (done) =>
          done.length === 0
            ? { name: "shell", arguments: { command, background: true, tty: true } }
            : done.length === 1
              ? { name: "shell_input", arguments: { jobId: jobOf(done[0]), text: "omega\n" } }
              : "Done.",
        () => "once",
      );
      controller.submit("start it and say your name");
      await vi.waitFor(() => expect(text()).toContain("Done."), { timeout: 45_000 });
      expect(results[0]).toContain("name? ");
      expect(results[1]).toContain("hello omega");
      expect(cards.at(-1)!.command).toContain("omega");
      expect([offered[0]!.includes("shell_input"), offered[1]!.includes("shell_input")]).toEqual([
        false,
        true,
      ]);
    },
    90_000,
  );

  it.runIf(isConfined)(
    "a no types nothing",
    async () => {
      const { controller, results, row, text } = await chat(
        (done) =>
          done.length === 0
            ? {
                name: "shell",
                arguments: {
                  command: 'read n; echo "got $n"; sleep 47',
                  background: true,
                  stdin: "",
                },
              }
            : done.length === 1
              ? { name: "shell_input", arguments: { jobId: jobOf(done[0]), text: "omega\n" } }
              : "Done.",
        (card) => (card.command.includes("omega") ? "deny" : "once"),
      );
      controller.submit("start it");
      await vi.waitFor(() => expect(text()).toContain("Done."), { timeout: 45_000 });
      expect(results[1]).not.toContain("got omega");
      expect(await row("job_")).toMatchObject({ status: "running" });
      expect((await row("job_"))!.output ?? "").not.toContain("omega");
    },
    90_000,
  );
});
