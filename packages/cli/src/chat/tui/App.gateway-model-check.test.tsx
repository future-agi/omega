/**
 * On the gateway backend a bare `/model <id>` used to switch to any word and save it as the project default, so a
 * typo broke every later turn. The id is now checked against the gateway's model list first; `/model gateway <id>`
 * still passes any id through, and an unreadable list keeps the old behaviour.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiModelOption, TuiStatus } from "./types.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
  model: "stub-model",
  providerId: "gateway",
  vendor: "gateway",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const GATEWAY_OPTIONS: readonly TuiModelOption[] = [
  { vendor: "gateway", label: "gateway", defaultModel: "stub-model", configured: true, via: "env" },
];

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function submitSlashLine(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  line: string,
): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) {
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

function gatewayController(listed: readonly string[] | undefined) {
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  let handlers: TuiEventHandlers | undefined;
  const switchModel = vi.fn(async (vendor: string, modelId?: string) => {
    const model = modelId ?? "stub-model";
    handlers?.onStatus({ model, providerId: "gateway", vendor, statusLabel: "model switched" });
    return { ok: true as const, vendor, model, providerId: "gateway", liveRebound: true };
  });
  const listGatewayModels = vi.fn(async () => listed);
  const controller: ChatTuiController = {
    ...base,
    start: (h: TuiEventHandlers) => {
      handlers = h;
      base.start(h);
      h.onModelOptions(GATEWAY_OPTIONS);
    },
    switchModel,
    listGatewayModels,
  };
  return { controller, switchModel, listGatewayModels };
}

describe("/model <id> on the gateway backend checks the gateway's model list", () => {
  it("an id the gateway does not list is not switched to or saved, and the note names the explicit form", async () => {
    const { controller, switchModel, listGatewayModels } = gatewayController([
      "stub-model",
      "other-model",
    ]);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={140} initialStatus={STATUS} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model zzbogus");
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").toContain("isn't in the gateway's model list"),
    );
    expect(lastFrame() ?? "").toContain("/model gateway zzbogus");
    expect(listGatewayModels).toHaveBeenCalledTimes(1);
    expect(switchModel).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("✓ model → zzbogus");
  });

  it("a listed id switches", async () => {
    const { controller, switchModel } = gatewayController(["stub-model", "other-model"]);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={140} initialStatus={STATUS} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model other-model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ model → other-model"));
    expect(switchModel).toHaveBeenCalledWith("gateway", "other-model");
  });

  it("/model gateway <id> passes any id through without the check", async () => {
    const { controller, switchModel, listGatewayModels } = gatewayController(["stub-model"]);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={140} initialStatus={STATUS} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model gateway custom-id");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ model → custom-id"));
    expect(switchModel).toHaveBeenCalledWith("gateway", "custom-id");
    expect(listGatewayModels).not.toHaveBeenCalled();
  });

  it("when the list cannot be read, the typed id switches as before", async () => {
    const { controller, switchModel } = gatewayController(undefined);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={140} initialStatus={STATUS} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model unlisted-id");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ model → unlisted-id"));
    expect(switchModel).toHaveBeenCalledWith("gateway", "unlisted-id");
  });
});
