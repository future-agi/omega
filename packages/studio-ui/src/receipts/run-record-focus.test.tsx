// @vitest-environment jsdom
// Deterministic fixtures only: the run record takes focus when it opens (its Close, at every width). Below 1024 px it
// is a modal sheet: aria-modal, and Tab and Shift+Tab stay inside it; from 1024 px it stays beside the story, not modal.
// Esc closes it once. A page with no matchMedia (jsdom, node) reads as wide.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditDrawer } from "./AuditDrawer.js";

const f = vi.hoisted(() => ({
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined },
    epoch: 1, gate: { kind: "ready" }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: async () => ({ receipts: [], total: 0 }), verifyReceipts: async () => ({ ok: true, length: 0 })
}));

let root: Root, host: HTMLDivElement, outside: HTMLButtonElement;
const close = vi.fn();
function widthOf(width: number | undefined) {
  if (width === undefined) { vi.stubGlobal("matchMedia", undefined); return; }
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query), min = /min-width:\s*(\d+)px/.exec(query);
    const matches = (max === null || width <= Number(max[1])) && (min === null || width >= Number(min[1]));
    return { matches, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
  });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  close.mockReset();
  outside = document.createElement("button"); outside.textContent = "Behind the sheet"; document.body.append(outside);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  outside.focus();
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); outside.remove();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
async function render() {
  await act(async () => root.render(<AuditDrawer close={close} entryId="entry" runId="run" threadId="thread" run={undefined} focus={undefined} />));
}
const drawer = () => host.querySelector<HTMLElement>('[data-testid="audit-drawer"]')!;
const closeButton = () => host.querySelector<HTMLElement>('[data-testid="drawer-close"]')!;
function key(name: string, shiftKey = false) {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }));
}

describe("the run record's focus", () => {
  it("focuses its Close when it opens at 1440, and stays beside the story (not modal)", async () => {
    widthOf(1440);
    await render();
    expect(document.activeElement).toBe(closeButton());
    expect(drawer().getAttribute("aria-modal")).toBeNull();
  });

  it("stays non-modal at 1024", async () => {
    widthOf(1024);
    await render();
    expect(document.activeElement).toBe(closeButton());
    expect(drawer().getAttribute("aria-modal")).toBeNull();
  });

  it("is a modal sheet at 390: focus on Close, Tab and Shift+Tab never leave it", async () => {
    widthOf(390);
    await render();
    expect(drawer().getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(closeButton());
    for (let step = 0; step < 6; step += 1) {
      key("Tab");
      expect(drawer().contains(document.activeElement)).toBe(true);
    }
    closeButton().focus();
    key("Tab", true);
    expect(drawer().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(outside);
  });

  it("closes once on Esc at 390 and at 1440", async () => {
    widthOf(390);
    await render();
    key("Escape");
    expect(close).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    root = createRoot(host);
    close.mockReset();
    widthOf(1440);
    await render();
    key("Escape");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reads as wide where the page has no matchMedia", async () => {
    widthOf(undefined);
    await render();
    expect(document.activeElement).toBe(closeButton());
    expect(drawer().getAttribute("aria-modal")).toBeNull();
  });
});
