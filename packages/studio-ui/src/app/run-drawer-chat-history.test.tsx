// @vitest-environment jsdom
// The chat's History stays open, as the one that was opened, while the page moves to another run of the same chat (a message that is
// sent starts one): it follows the run the page shows and does not take the focus. Another chat closes it, and any other drawer closes
// with its run.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DrawerProps } from "./registry.js";
import { RunDrawerHost, useRunDrawer } from "./run-drawer.js";

const mounts = vi.hoisted(() => vi.fn());
vi.mock("./registry.js", () => {
  const Drawer = ({ runId, run }: DrawerProps) => {
    useEffect(() => {
      mounts();
    }, []);
    return <aside data-testid="drawer" data-run={runId} data-model={run?.runId} />;
  };
  return {
    STUDIO_DRAWERS: [
      { id: "thread-history", label: "History", Drawer },
      { id: "audit", label: "Run record", Drawer },
    ],
  };
});

let root: Root, host: HTMLElement, drawers: ReturnType<typeof useRunDrawer>;
function Page({
  runId,
  threadId,
}: {
  readonly runId: string;
  readonly threadId: string | undefined;
}) {
  drawers = useRunDrawer(runId, threadId);
  return (
    <>
      <textarea id="message" />
      <RunDrawerHost
        control={drawers}
        entryId="entry"
        runId={runId}
        threadId={threadId}
        run={{ runId } as never}
      />
    </>
  );
}
const show = (runId: string, threadId: string | undefined = "thread_1") =>
  act(async () => root.render(<Page runId={runId} threadId={threadId} />));
const drawer = () => host.querySelector<HTMLElement>('[data-testid="drawer"]');
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mounts.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show("run_1");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("History while the chat goes on", () => {
  it("stays open on the next message's run, without being opened afresh or taking the focus", async () => {
    await act(async () => drawers.openDrawer("thread-history"));
    host.querySelector<HTMLElement>("#message")!.focus();
    await show("run_2");
    expect(drawer()?.dataset).toMatchObject({ run: "run_2", model: "run_2" });
    expect(mounts).toHaveBeenCalledOnce();
    expect(document.activeElement?.id).toBe("message");
  });

  it("follows the page after a saved point of an older turn moved the map", async () => {
    await act(async () => drawers.openDrawer("thread-history"));
    await act(async () => drawers.follow!("run_1", "run_0"));
    await show("run_0");
    await show("run_2");
    expect(drawer()?.dataset.run).toBe("run_2");
    expect(mounts).toHaveBeenCalledOnce();
  });

  it("closes with its chat", async () => {
    await act(async () => drawers.openDrawer("thread-history"));
    await show("run_9", "thread_2");
    expect(drawer()).toBeNull();
  });

  it("leaves a run's own drawer closing with its run", async () => {
    await act(async () => drawers.openDrawer("audit"));
    await show("run_2");
    expect(drawer()).toBeNull();
  });

  it("leaves a drawer open when the page only learns the chat of the run it shows", async () => {
    await show("run_5", undefined);
    await act(async () => drawers.openDrawer("audit"));
    await show("run_5", "thread_5");
    expect(drawer()?.dataset.run).toBe("run_5");
  });
});
