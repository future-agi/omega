/**
 * Lead ruling 243: in the full-screen terminal a one-token `/model <shorthand>` switches the way line mode's
 * `/model <name>` does, reading the same alias table (connect/model-aliases.ts) for the active vendor. At 5761599db
 * `/model fable` on the anthropic backend opened the picker with the note "isn't a known model", and only
 * `/model anthropic fable` switched.
 *
 * Lead ruling 266: the switch also hands the controller the name typed (`fable`), so the HUD reads
 * `fable-5-2 (from fable)` after `/model fable` as it does after `--model fable`; the `✓ model →` line is unchanged.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { chatRequestedModel } from "../session-model-label.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  providerId: "claude-opus-4-8",
  vendor: "anthropic",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Type a slash line, dismiss the slash panel it opens, and submit it (the helper App.picker-current.test.tsx uses). */
async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/\u00b7 esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27));
  }
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/\bsend\b|\bqueue\b|\bsteer\b/i);
    expect(frame).not.toMatch(/run command|run typed/i);
  });
  await settleInkInput();
  stdin.write("\r");
}

/**
 * The demo controller with a switch that paints the frame the live controller paints (live-controller.ts
 * `switchLiveModel`): the id it bound and the name typed for it. live-controller-model-label.test.ts pins the real one.
 */
function liveLikeController(): ChatTuiController & { readonly switchModel: ReturnType<typeof vi.fn> } {
  const base = createMockTuiController({ schedule: (fn) => { fn(); } });
  let handlers: TuiEventHandlers | undefined;
  return {
    ...base,
    start: (h: TuiEventHandlers) => { handlers = h; return base.start(h); },
    switchModel: vi.fn(async (vendor: string, modelId?: string, requestedName?: string) => {
      const result = await base.switchModel!(vendor, modelId);
      if (result.ok) handlers?.onStatus({ model: result.model, requestedModel: chatRequestedModel(requestedName ?? modelId, result.model) });
      return result;
    })
  };
}

/** The demo controller (Anthropic configured) with its switch spied. */
function spiedController(): ChatTuiController & { readonly switchModel: ReturnType<typeof vi.fn> } {
  const base = createMockTuiController({ schedule: (fn) => { fn(); } });
  return { ...base, switchModel: vi.fn(base.switchModel!.bind(base)) };
}

describe("full-screen /model <shorthand> switches like line mode", () => {
  it("/model fable on the anthropic backend switches to claude-fable-5-2 without opening the picker", async () => {
    const controller = spiedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} columns={110} initialStatus={STATUS} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model fable");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("anthropic", "claude-fable-5-2", "fable"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\u2713 model \u2192 claude-fable-5-2"));
    expect(controller.switchModel).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").not.toContain("isn't a known model");
    expect(lastFrame() ?? "").not.toContain("select model");
  });

  it("lead ruling 266: --model fable's HUD reads fable-5-2 (from fable), and /model fable then shows the same label", async () => {
    const controller = liveLikeController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "claude-fable-5-2", providerId: "claude-fable-5-2", requestedModel: { name: "fable", model: "claude-fable-5-2" } }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    expect(lastFrame() ?? "").toContain("fable-5-2 (from fable)");
    // Picker-free switch away to a full id: the HUD drops the suffix.
    await submitSlashLine(stdin, lastFrame, "/model claude-opus-4-8");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\u2713 model \u2192 claude-opus-4-8"));
    expect(controller.switchModel).toHaveBeenLastCalledWith("anthropic", "claude-opus-4-8");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("(from "));
    // `/model fable`: the switch names the id and the HUD the same label as the launch.
    await submitSlashLine(stdin, lastFrame, "/model fable");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\u2713 model \u2192 claude-fable-5-2"));
    expect(controller.switchModel).toHaveBeenLastCalledWith("anthropic", "claude-fable-5-2", "fable");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("fable-5-2 (from fable)"));
    expect(lastFrame() ?? "").not.toContain("\u2713 model \u2192 claude-fable-5-2 (from");
  });

  it("the switch line names the provider when the chat moves to another one", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const switchModel = vi.fn(async (vendor: string, modelId?: string) =>
      ({ ok: true as const, vendor, model: modelId ?? "default", providerId: vendor, liveRebound: true }));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, switchModel }} columns={110} initialStatus={{ ...STATUS, model: "mistralai/mistral-large", providerId: "openrouter", vendor: "openrouter" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model anthropic:claude-opus-4-8");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\u2713 model \u2192 anthropic/claude-opus-4-8"));
    expect(switchModel).toHaveBeenLastCalledWith("anthropic", "claude-opus-4-8", "anthropic:claude-opus-4-8");
  });

  it("control: a name that is neither a listed id nor a shorthand still opens the picker with its note", async () => {
    const controller = spiedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} columns={110} initialStatus={STATUS} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model fabel");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\"fabel\" isn't a known model"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("select model"));
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("control: on another backend, Anthropic's shorthand is not that backend's, so the picker opens with its note", async () => {
    const controller = spiedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110} initialStatus={{ ...STATUS, model: "gpt-5.5", providerId: "gpt-5.5", vendor: "openai" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model fable");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\"fable\" isn't a known model"));
    expect(controller.switchModel).not.toHaveBeenCalled();
  });
});
