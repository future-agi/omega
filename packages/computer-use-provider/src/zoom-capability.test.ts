import { expect, it, vi } from "vitest";
import { ComputerUseController } from "./controller.js";
import { anthropicComputerTool, parseAnthropicComputerAction } from "./native-anthropic.js";
import { performNativeCall } from "./native.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

it("keeps zoom disabled on a desktop that cannot capture an exact region crop", async () => {
  const desktop = new RecordingDesktop();
  const screenshot = vi.spyOn(desktop, "screenshot");
  const controller = new ComputerUseController({ desktop });
  expect(controller.supportsZoom).toBe(false);
  expect(anthropicComputerTool("computer_toolset_20260801", controller.screen, { zoom: controller.supportsZoom }).tool.configs).toEqual({ zoom: { enabled: false } });
  const result = await performNativeCall(controller, "anthropic.zoom", () =>
    parseAnthropicComputerAction("zoom", { region: [4, 8, 16, 20] }, controller.screen, undefined, { zoom: controller.supportsZoom }));
  expect(result).toEqual({ ok: false, seqs: [], error: "'zoom' is not an action this desktop carries out" });
  expect(screenshot).not.toHaveBeenCalled(); // Never substitute a full screenshot for the requested region.
});

it("enables zoom on a desktop that captures the exact region", async () => {
  const desktop = Object.assign(new RecordingDesktop(), {
    zoom: vi.fn(async () => Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 12, 0, 0, 0, 12, 8, 2, 0, 0, 0
    ]))
  });
  const screenshot = vi.spyOn(desktop, "screenshot");
  const controller = new ComputerUseController({ desktop, settleMs: 0 });
  expect(controller.supportsZoom).toBe(true);
  expect(anthropicComputerTool("computer_toolset_20260801", controller.screen, { zoom: controller.supportsZoom }).tool.configs).toEqual({ zoom: { enabled: true } });
  const result = await performNativeCall(controller, "anthropic.zoom", () =>
    parseAnthropicComputerAction("zoom", { region: [4, 8, 16, 20] }, controller.screen, undefined, { zoom: controller.supportsZoom }));
  expect(result).toMatchObject({ ok: true, seqs: [expect.any(Number)] });
  expect(desktop.zoom).toHaveBeenCalledWith([4, 8, 16, 20]);
  expect(screenshot).not.toHaveBeenCalled();
});
