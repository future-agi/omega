/**
 * D1 (stuck-states lane) — `/background` left a GHOST busy HUD in the terminal.
 *
 * The background runtime was built with the controller's raw process io, so the lane's start receipt
 * (and the artifact-only notice, and the worktree-sweep receipts) went straight to `process.stdout`,
 * outside Ink. Ink's next frame then erased its own previous height from a cursor that the raw rows had
 * moved, wiping the receipt's tail and leaving the busy frame (`running /background · esc to
 * interrupt` + `agent working · ⌃C stop · ⏎ queue next turn`) committed to scrollback. The controller
 * itself went idle; the screen kept saying "working" until the ghost scrolled away (PTY sweep sessions
 * s00837/s00885, flows f0011/f0004: every later case read stuck-busy).
 *
 * These drive the REAL live controller: a lane's output must reach the transcript through the handlers,
 * never raw stdout, and a running lane must never hold the foreground HUD busy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
} as const;

function isSideCall(request: ModelRequest): boolean {
  return request.agent.id === "harness-skeptic"
    || request.agent.id === "omega-executed-spec-verifier"
    || request.agent.id === "chat-model-skeptic-verifier";
}

/** Answers the foreground normally; a background lane (`chat-sub-*`) waits on a gate the test opens. */
class GatedLaneProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  laneStarted = false;
  readonly laneAgents: string[] = [];
  private open: () => void = () => {};
  private readonly gate = new Promise<void>((resolve) => { this.open = resolve; });
  release(): void { this.open(); }
  private async lane(): Promise<void> {
    this.laneStarted = true;
    await this.gate;
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isSideCall(request)) return SKEPTIC;
    if (request.agent.id.startsWith("chat-sub-")) {
      this.laneAgents.push(`${request.agent.id}: ${request.agent.name}`);
      await this.lane();
      return { content: "lane findings: inspected the docs" };
    }
    return { content: "foreground answer" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: SKEPTIC };
      return;
    }
    if (request.agent.id.startsWith("chat-sub-")) {
      this.laneAgents.push(`${request.agent.id}: ${request.agent.name}`);
      await this.lane();
      yield { kind: "model.stream.delta", content: "lane findings: inspected the docs" };
      yield { kind: "model.stream.completed", response: { content: "lane findings: inspected the docs" } };
      return;
    }
    yield { kind: "model.stream.delta", content: "foreground answer" };
    yield { kind: "model.stream.completed", response: { content: "foreground answer" } };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const lastStatus = (frames: readonly Partial<TuiStatus>[]): Partial<TuiStatus> =>
  frames.reduce<Partial<TuiStatus>>((acc, frame) => ({ ...acc, ...frame }), {});

describe("live TUI controller — a background lane's output goes through the TUI, never raw stdout", () => {
  let dir: string;
  const controllers: ChatTuiController[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-bg-lane-"));
    vi.stubEnv("OMEGA_HOME", path.join(dir, "home"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.allSettled(controllers.splice(0).map(async (controller) => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }));
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  function mkController(provider: ModelProvider): ChatTuiController {
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: dir },
      args: ["--model", "fixture", "--no-society-auto", "--lean"],
      workspaceRoot: dir,
    });
    controllers.push(controller);
    return controller;
  }

  it("/background: the start receipt (and the artifact-only notice) land in the transcript, the HUD goes idle while the lane runs, /tasks lists it", async () => {
    const provider = new GatedLaneProvider();
    const c = collector();
    const controller = mkController(provider);
    await controller.start(c.handlers);
    await vi.waitFor(() => expect(lastStatus(c.status).busy).toBe(false), { timeout: 10_000 });

    const rawWrites: string[] = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      rawWrites.push(typeof chunk === "string" ? chunk : String(chunk));
      return (realWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);

    const messageFloor = c.messages.length;
    const statusFloor = c.status.length;
    // `coder` in a folder that is not a git repo: the lane runs artifact-only, which ALSO prints the
    // one-time "parallel tasks can only propose changes here" notice through the runtime's io.
    controller.dispatchSlash!("/background coder fix the flaky test");
    await vi.waitFor(() => expect(provider.laneStarted).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(c.status.slice(statusFloor).some((s) => s.busy === true)).toBe(true));
    await vi.waitFor(() => expect(lastStatus(c.status).busy).toBe(false), { timeout: 5_000 });

    const posted = c.messages.slice(messageFloor).map((m) => m.text).join("\n");
    expect(posted).toMatch(/background task bg-1 started → Coder/);
    expect(posted).toMatch(/inspect\s+: \/tasks · \/task <id>/);
    expect(posted).toMatch(/This folder is not a git repo/);
    // Nothing of the lane's output bypassed Ink: a raw write is what left the ghost busy frame.
    const raw = rawWrites.join("");
    expect(raw).not.toMatch(/background task bg-\d+ started/);
    expect(raw).not.toMatch(/parallel tasks can only propose changes/);

    // The lane is STILL running (its model call is gated) and the foreground is idle and usable.
    expect(lastStatus(c.status).busy).toBe(false);
    const tasksFloor = c.messages.length;
    controller.dispatchSlash!("/tasks");
    await vi.waitFor(() => expect(c.messages.slice(tasksFloor).map((m) => m.text).join("\n")).toMatch(/bg-1/), { timeout: 5_000 });
    expect(lastStatus(c.status).busy).toBe(false);

    provider.release();
  }, 30_000);

  it("/background starts a ready-made role and the project's own role by name", async () => {
    await mkdir(path.join(dir, ".omega", "agents"), { recursive: true });
    await writeFile(path.join(dir, ".omega", "agents", "writer.json"), JSON.stringify({
      id: "writer", name: "House writer", instructions: "Write in our house style.", model: "fixture"
    }));
    recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    const provider = new GatedLaneProvider();
    provider.release();
    const c = collector();
    const controller = mkController(provider);
    await controller.start(c.handlers);
    await vi.waitFor(() => expect(lastStatus(c.status).busy).toBe(false), { timeout: 10_000 });

    expect(await controller.readGettingStartedProgress!()).toEqual({ team: false, review: false, lessons: false });
    controller.dispatchSlash!("/background tutor explain closures");
    await vi.waitFor(() => expect(provider.laneAgents).toEqual(["chat-sub-tutor: Tutor"]), { timeout: 10_000 });
    controller.dispatchSlash!("/background writer draft the release note");
    await vi.waitFor(() => expect(provider.laneAgents.slice(1)).toEqual(["chat-sub-writer: House writer"]), { timeout: 10_000 });
    // A finished lane is what ticks "Run work with a team" in the getting-started list.
    await vi.waitFor(async () => expect(await controller.readGettingStartedProgress!()).toMatchObject({ team: true }), { timeout: 10_000 });
  }, 30_000);
});
