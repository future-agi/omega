import { describe, expect, it } from "vitest";
import type { ToolExecutionContext } from "@omega/core";
import { ComputerUseController, ComputerUseRefusedError } from "./controller.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("takeover across asynchronous work (SEC-TOOLS-614-02)", () => {
  for (const endBeforeResume of [false, true]) {
    for (const action of ["screenshot", "click"] as const) {
      it(`drops an in-flight ${action} image even if takeover ${endBeforeResume ? "ended" : "is active"}`, async () => {
        const desktop = new RecordingDesktop();
        const png = await desktop.screenshot();
        const entered = deferred<void>();
        const shot = deferred<Uint8Array>();
        desktop.screenshot = async () => { entered.resolve(); return shot.promise; };
        const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
        const tool = createComputerUseTools(controller).find((t) => t.name === `computer_${action}`)!;
        const media: unknown[] = [];
        const context = { emitMedia: (parts: unknown[]) => { media.push(...parts); return { accepted: true }; } } as unknown as ToolExecutionContext;
        const pending = Promise.resolve(tool.execute(action === "click" ? { x: 1, y: 2 } : {}, context)).then(
          (value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error })
        );
        await entered.promise;
        await controller.startTakeover();
        if (endBeforeResume) await controller.endTakeover();
        shot.resolve(png);
        const result = await pending;
        expect(media).toEqual([]);
        expect(controller.record.events().filter((e) => e.kind === "screenshot")).toEqual([]);
        expect(await controller.record.screenshot("shot-3")).toBeUndefined();
        if (action === "screenshot") {
          expect(result.error).toBeInstanceOf(ComputerUseRefusedError);
          expect(desktop.performed).toEqual([]);
          expect(controller.record.events().some((e) => e.kind === "action.refused")).toBe(true);
        } else {
          expect(result.error).toBeUndefined();
          expect(desktop.performed).toHaveLength(1);
          expect(result.value).not.toHaveProperty("screenshot");
        }
      });
    }

    it(`refuses an approved action when takeover ${endBeforeResume ? "started and ended" : "started"} during approval`, async () => {
      const desktop = new RecordingDesktop();
      const entered = deferred<void>();
      const answer = deferred<boolean>();
      const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false,
        policy: { approve: async () => { entered.resolve(); return answer.promise; } }
      });
      const pending = controller.perform({ type: "key", keys: "super+e" }).catch((error: unknown) => error);
      await entered.promise;
      await controller.startTakeover();
      if (endBeforeResume) await controller.endTakeover();
      answer.resolve(true);
      expect(await pending).toBeInstanceOf(ComputerUseRefusedError);
      expect(desktop.performed).toEqual([]);
      expect(controller.record.events().at(-1)?.kind).toBe("action.refused");
    });
  }

  it("marks takeover before awaiting desktop startup", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred<void>();
    const started = deferred<void>();
    desktop.start = async () => { entered.resolve(); await started.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    const pending = controller.perform({ type: "key", keys: "ctrl+s" }).catch((error: unknown) => error);
    await entered.promise;
    const takeover = controller.startTakeover();
    expect(controller.takeoverActive).toBe(true);
    started.resolve();
    await takeover;
    expect(await pending).toBeInstanceOf(ComputerUseRefusedError);
    expect(desktop.performed).toEqual([]);
  });

  it("does not reactivate an ended takeover when its viewer finishes opening", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred<void>();
    const ready = deferred<void>();
    const open = desktop.openViewer.bind(desktop);
    desktop.openViewer = async () => { entered.resolve(); await ready.promise; return open(); };
    const controller = new ComputerUseController({ desktop });
    const takeover = controller.startTakeover();
    await entered.promise;
    await controller.endTakeover();
    ready.resolve();
    expect(await takeover).toEqual({});
    expect(controller.takeoverActive).toBe(false);
    expect(desktop.viewersClosed).toBe(1);
  });

  it("rechecks after fetching the active window, before storing an explicit screenshot", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred<void>();
    const title = deferred<string>();
    desktop.activeWindowTitle = async () => { entered.resolve(); return title.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    const pending = controller.perform({ type: "screenshot" }).catch((error: unknown) => error);
    await entered.promise;
    await controller.startTakeover();
    title.resolve("private window");
    expect(await pending).toBeInstanceOf(ComputerUseRefusedError);
    expect(controller.record.events().filter((e) => e.kind === "screenshot")).toEqual([]);
  });
});
