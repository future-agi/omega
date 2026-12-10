// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AuditDrawer } from "../receipts/AuditDrawer.js";
import { DrawerChunkShell } from "./chunk-frame.js";
import { lazyChunk } from "./lazy-chunk.js";
import type { DrawerProps, DrawerRegistration } from "./registry.js";
import { RunDrawerHost, useRunDrawer } from "./run-drawer.js";

const drawers = vi.hoisted((): DrawerRegistration[] => []);
vi.mock("./registry.js", () => ({ STUDIO_DRAWERS: drawers }));
const session = vi.hoisted(() => ({ connection: { call: (read: (api: unknown) => unknown) => read({}) } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: async () => ({ receipts: [], total: 0 }), verifyReceipts: async () => ({ ok: true, length: 0 })
}));

it("keeps focus on More if the user returns to it before the Run record loads", async () => {
  let release!: (drawer: typeof AuditDrawer) => void;
  const Drawer = lazyChunk<DrawerProps>(() => new Promise((resolve) => { release = resolve; }), {
    label: "Run record", Shell: (props) => <DrawerChunkShell {...props} title="Run record" />
  });
  drawers.push({ id: "audit", label: "Run record", Drawer });
  function Page() {
    const control = useRunDrawer(undefined);
    return <><button onClick={() => control.openDrawer("audit")}>More</button>
      <RunDrawerHost control={control} entryId="entry" runId={undefined} threadId={undefined} run={undefined} /></>;
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Page />); });
    const opener = host.querySelector("button")!;
    await act(async () => { opener.focus(); opener.click(); });
    const shellClose = host.querySelector('[aria-label="Close run record"]');
    expect(shellClose).not.toBeNull();
    expect(document.activeElement).toBe(shellClose);

    opener.focus();
    expect(document.activeElement).toBe(opener);
    await act(async () => { release(AuditDrawer); });
    const record = host.querySelector('[data-testid="audit-drawer"]');
    expect(record).not.toBeNull();
    expect(shellClose?.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);

    const loadedClose = record!.querySelector<HTMLButtonElement>('button[aria-label="Close the run record"]')!;
    loadedClose.focus();
    await act(async () => { loadedClose.click(); });
    expect(record?.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);

    // Opening an already loaded chunk has no shell to hand off from.
    await act(async () => { opener.click(); });
    expect(document.activeElement).toBe(host.querySelector('button[aria-label="Close the run record"]'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    drawers.pop();
    vi.unstubAllGlobals();
  }
});
