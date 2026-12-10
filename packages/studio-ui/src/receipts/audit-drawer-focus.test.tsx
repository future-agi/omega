// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawerChunkShell } from "../app/chunk-frame.js";
import { AuditDrawer } from "./AuditDrawer.js";

const session = vi.hoisted(() => ({ connection: { call: (read: (api: unknown) => unknown) => read({}) } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: async () => ({ receipts: [], total: 0 }), verifyReceipts: async () => ({ ok: true, length: 0 })
}));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each([true, false])("focuses Close after the Run record shell swap (shell focused: %s)", async (shellFocused) => {
  const close = () => undefined;
  const outside = <button type="button" data-testid="outside">Outside</button>;
  await act(async () => root.render(<>{outside}<DrawerChunkShell title="Run record" close={close} failed={false} /></>));
  const before = host.querySelector<HTMLButtonElement>(shellFocused ? "[role=dialog] header button" : "[data-testid=outside]")!;
  before.focus();
  expect(document.activeElement).toBe(before);

  await act(async () => root.render(<>{outside}<AuditDrawer close={close} entryId="entry" runId={undefined}
    threadId={undefined} run={undefined} focus={undefined} /></>));
  const drawer = host.querySelector('[data-testid="audit-drawer"]')!;
  expect(drawer).not.toBeNull();
  // Focus moved away from the loading frame (to the composer, say) stays where it is.
  expect(document.activeElement).toBe(shellFocused ? drawer.querySelector("header button") : before);
});
