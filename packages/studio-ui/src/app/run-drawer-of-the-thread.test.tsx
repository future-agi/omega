// @vitest-environment jsdom
// History is about the whole conversation: a message sent for it, which is another run, leaves it open as it stands, and the cursor
// where it was. Another conversation closes it, and any other drawer, which is about one run, closes with that run.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DrawerProps } from "./registry.js";

vi.mock("./registry.js", () => {
  let mounts = 0;
  const Drawer = ({ runId }: DrawerProps) => {
    const [mount] = useState(() => ++mounts);
    return <aside data-testid="drawer" data-run={runId} data-mount={mount} />;
  };
  return {
    STUDIO_DRAWERS: ["thread-history", "run-record"].map((id) => ({ id, label: id, Drawer })),
  };
});
import { useState } from "react";
import { RunDrawerHost, useRunDrawer } from "./run-drawer.js";

const host = document.createElement("div");
let root: Root;
let control: ReturnType<typeof useRunDrawer>;
function Page({ runId, threadId }: { readonly runId: string; readonly threadId: string }) {
  control = useRunDrawer(runId, threadId);
  return (
    <RunDrawerHost
      control={control}
      entryId="desk"
      runId={runId}
      threadId={threadId}
      run={undefined}
    />
  );
}
const show = (runId: string, threadId = "chat") =>
  act(async () => root.render(<Page runId={runId} threadId={threadId} />));
const drawer = () => {
  const { run, mount } = host.querySelector<HTMLElement>('[data-testid="drawer"]')?.dataset ?? {};
  return run === undefined ? undefined : { run, mount };
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(host);
  root = createRoot(host);
  await show("run_1");
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("leaves History open for the next message of the conversation, and closes it with the conversation", async () => {
  await act(async () => control.openDrawer("thread-history"));
  const first = drawer();
  expect(first?.run).toBe("run_1");
  await show("run_2");
  expect(drawer()).toEqual({ run: "run_2", mount: first?.mount });
  await show("run_3", "another chat");
  expect(drawer()).toBeUndefined();
});

it("closes a drawer about one run with that run", async () => {
  await act(async () => control.openDrawer("run-record"));
  expect(drawer()?.run).toBe("run_1");
  await show("run_2");
  expect(drawer()).toBeUndefined();
});
