/**
 * F2 — the live controller tells the TUI when its command registry did not know a slash line.
 *
 * The "Unknown command" card is rendered here, so this is the only place that knows a line was not a
 * command. Without the signal the TUI could not give `/fix the bug` back to the user; with a
 * composer-side guess instead, workspace extensions and skills (`/my-skill …`, registered at runtime
 * and absent from the static menu list) would have been misread as prose. Hosted-backend refusals
 * are real answers and must not be offered as "send as a message".
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { NO_KEY_FIELD } from "./form-command.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

class QuietProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function startController(): Promise<{ controller: ChatTuiController; unknown: string[]; messages: TuiMessage[] }> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-unknown-slash-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const unknown: string[] = [];
  const messages: TuiMessage[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onUnknownSlash: (line) => unknown.push(line),
    onExit: () => {}
  };
  const controller = createLiveTuiController({
    io: { provider: new QuietProvider(), memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, workspaceRoot });
  await controller.start(handlers);
  return { controller, unknown, messages };
}

describe("live controller — onUnknownSlash (F2)", () => {
  it("fires for a line the registry does not know, after the Unknown-command card", async () => {
    const { controller, unknown, messages } = await startController();
    controller.dispatchSlash!("/fix the bug");
    await vi.waitFor(() => expect(unknown).toEqual(["/fix the bug"]), { timeout: 8_000 });
    expect(messages.some((m) => m.role === "system" && /Unknown (slash )?command/.test(m.text))).toBe(true);
  }, 30_000);

  it("does not fire for a registered command, nor for a hosted-backend refusal", async () => {
    const { controller, unknown, messages } = await startController();
    controller.dispatchSlash!("/tools");
    await vi.waitFor(() => expect(messages.some((m) => m.role === "system" && /tools|file_read|terminal/.test(m.text))).toBe(true), { timeout: 8_000 });
    const before = messages.length;
    controller.dispatchSlash!("/ultrareview this branch");
    await vi.waitFor(() => expect(messages.length).toBeGreaterThan(before), { timeout: 8_000 });
    expect(unknown).toEqual([]);
  }, 30_000);
});

describe("live controller: the end of a command", () => {
  it("is when the promise settles, and /setup says at its end where the key field is", async () => {
    const { controller, messages } = await startController();
    const before = messages.length;
    await controller.dispatchSlash!("/setup");
    const answer = messages.slice(before).map((message) => message.text);
    expect(answer).toHaveLength(1);
    expect(answer[0]?.trimEnd().endsWith(NO_KEY_FIELD)).toBe(true);
    await controller.dispatchSlash!("/setup status");
    expect(messages.at(-1)?.text).not.toContain(NO_KEY_FIELD);
  }, 30_000);
});
