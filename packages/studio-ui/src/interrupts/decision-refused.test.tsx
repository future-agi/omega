// @vitest-environment jsdom
// A viewer (a caller whose list refuses running, so resuming or stopping a run too) on a conversation that waits for an answer:
// the waiting card's Send answer (and an approval's Approve and Reject) and the waiting composer's Stop are off in the one refused
// look (aria-disabled, the run ability's sentence from caller-may.ts as their title), the reason is one visible line on the card,
// and nothing on the page asks him for a decision. Real components on a connection whose info names a viewer; deterministic
// component interactions in jsdom, not browser evidence.
import type { StudioCaller, StudioInfo, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { ComposerBar } from "../input/ComposerBar.js";
import { DecisionCard } from "./DecisionCard.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "deploy"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const sam: StudioCaller = { name: "Sam Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Editor", kind: "user", may: ["run", "threads:create"] };
const view = { steps: [
  { nodeId: "input", kind: "input", status: "succeeded", output: { message: "Refund order A-1001" } },
  { nodeId: "ask", kind: "wait", status: "waiting" }
] } as unknown as StudioRunView;
const wait: StudioInterrupt = {
  id: "i1", runId: "r", threadId: "t", entryId: "support", workflowId: "support", kind: "wait", nodeId: "ask", label: "Which amount?", key: "k1",
  checkpointId: "cp", reason: "Which amount should be refunded?", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const approval: StudioInterrupt = { ...wait, id: "i2", kind: "approval", decisions: ["approve", "reject"], reason: "Send the refund?" };
const REASON = CALLER_REFUSED_REASON.run;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });

function Waiting({ interrupt, onCancel }: { readonly interrupt: StudioInterrupt; readonly onCancel: () => void }): ReactElement {
  return <>
    <DecisionCard interrupt={interrupt} asker="Ask the amount" view={view} title={(nodeId) => nodeId} onDecided={() => undefined}
      onSelectNode={() => undefined} canOpenRecord={false} turnStatus="waiting" />
    <ComposerBar agent="Support" phase={{ kind: "waiting" }} onCancel={onCancel} onContinue={() => undefined} busy={false} problem={undefined} />
  </>;
}
async function show(caller: StudioCaller, interrupt: StudioInterrupt, onCancel: () => void = () => undefined): Promise<{ page: HTMLElement; calls: ReturnType<typeof vi.fn> }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  const calls = vi.fn(() => new Promise<never>(() => undefined));
  vi.spyOn(connection, "call").mockImplementation(calls as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><Waiting interrupt={interrupt} onCancel={onCancel} /></ConnectionProvider>));
  return { page: host, calls };
}
/** Each visible text that says a role refused something. */
function refusalLines(page: HTMLElement): string[] {
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  const found: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) if ((node.textContent ?? "").includes("Your role can't")) found.push(node.textContent!.trim());
  return found;
}
const button = (page: HTMLElement, testId: string) => page.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
function expectRefused(control: HTMLButtonElement): void {
  expect(control, "control shown").not.toBeNull();
  expect(control.getAttribute("aria-disabled")).toBe("true");
  expect(control.title).toBe(REASON);
}

describe("a viewer's waiting card offers no decision", () => {
  it("Send answer and Stop are off in the refused look, the reason is said once, and nothing asks him for a decision", async () => {
    const onCancel = vi.fn();
    const { page, calls } = await show(sam, wait, onCancel);
    expectRefused(button(page, "decision-answer"));
    expectRefused(button(page, "run-stop"));
    expect(refusalLines(page)).toEqual([REASON]);
    // The other refused controls point at the card's one line.
    const line = page.querySelector<HTMLElement>('[data-testid="decision-refused"]')!;
    expect(line.textContent).toBe(REASON);
    expect(button(page, "decision-answer").getAttribute("aria-describedby")).toBe(line.id);
    const text = page.textContent ?? "";
    expect(text).not.toMatch(/your decision/i);
    expect(text).not.toContain("Waiting for you");
    // A click (or ⌘↵) sends nothing; Stop stops nothing.
    await act(async () => { button(page, "decision-answer").click(); });
    await act(async () => { page.querySelector<HTMLElement>('[data-testid="decision"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    await act(async () => { button(page, "run-stop").click(); });
    expect(calls).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("an approval's Approve and Reject are off the same way, with the reason said once and no \"your approval\"", async () => {
    const { page, calls } = await show(sam, approval);
    expectRefused(button(page, "decision-approve"));
    expectRefused(button(page, "decision-reject"));
    expectRefused(button(page, "run-stop"));
    expect(refusalLines(page)).toEqual([REASON]);
    expect(page.textContent ?? "").not.toMatch(/your (decision|approval)/i);
    await act(async () => { button(page, "decision-approve").click(); });
    expect(calls).not.toHaveBeenCalled();
  });

  it("a caller whose list allows running is asked as before", async () => {
    const { page } = await show(ada, wait);
    expect(button(page, "decision-answer").getAttribute("aria-disabled")).toBeNull();
    expect(button(page, "run-stop").getAttribute("aria-disabled")).toBeNull();
    expect(refusalLines(page)).toEqual([]);
    expect(page.textContent).toContain("Waiting for you");
    expect(page.textContent).toContain("waiting for your decision above");
  });
});
