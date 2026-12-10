// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { ApprovalForm } from "./DecisionForms.js";
import { DecisionCard } from "./DecisionCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: {
  call: (request: (api: StudioClient) => unknown) => request(transport as unknown as StudioClient)
} }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const approval: StudioInterrupt = {
  id: "amount-review", runId: "refund-run", threadId: "refund-thread", entryId: "refunds", workflowId: "refunds", kind: "approval",
  nodeId: "review", label: "Review refund", key: "review", checkpointId: "cp", reason: "Check the refund amount.",
  input: { amount: 84 }, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  allowedDecisions: ["approve", "edit", "reject"],
  inputSchema: { type: "object", properties: { amount: { type: "integer", title: "Amount", minimum: 1 } }, required: ["amount"] },
  status: "pending", resolution: null, createdAt: "2026-11-24T10:00:00.000Z", updatedAt: "2026-11-24T10:00:00.000Z", expiresAt: null
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount());
  host?.remove();
  host = undefined; root = undefined;
  transport.send.mockReset();
});

function refundCard(view?: StudioRunView) {
  return <DecisionCard interrupt={approval} asker="Review refund" view={view} title={(id) => id}
    onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} mayTakeFocus={() => false} />;
}

async function mount(node: ReactElement): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}

async function change(field: HTMLInputElement, value: string) {
  await act(async () => {
    field.value = value;
    Simulate.change(field);
  });
}

it("clears a local Amount error when the reviewer corrects the field before submitting again", async () => {
  const decide = vi.fn();
  const card = await mount(<ApprovalForm interrupt={approval} busy={false} problems={new Map()} decide={decide} />);
  const field = card.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
  expect(field.value).toBe("84");
  await change(field, "oops");
  await act(async () => Simulate.submit(card.querySelector("form")!));
  expect(decide).not.toHaveBeenCalled();
  expect(card.querySelector('[role="alert"]')?.textContent).toBe("Amount must be a number.");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  await change(field, "36");
  expect(field.value).toBe("36");
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(field.getAttribute("aria-invalid")).toBe("false");
});

it("clears a server Amount error when the reviewer corrects the field before submitting again", async () => {
  transport.send.mockRejectedValueOnce(new StudioClientError(422, "invalid_tool_arguments", "The amount does not fit", {
    problems: [{ path: "$.amount", message: "must be less than 100" }]
  }));
  const card = await mount(refundCard());
  const field = card.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
  await change(field, "120");
  await act(async () => Simulate.submit(card.querySelector("form")!));
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(card.querySelector('[role="alert"]')?.textContent).toContain("must be less than 100");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  await change(field, "36");
  expect(field.value).toBe("36");
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(field.getAttribute("aria-invalid")).toBe("false");
});

it("renders one Amount on the editable refund card when the preceding step proposed that same amount", async () => {
  const view = { steps: [
    { nodeId: "propose", kind: "tool", status: "succeeded", output: {}, toolResult: { content: { amount: 84 } } },
    { nodeId: "review", kind: "approval", status: "waiting" }
  ] } as unknown as StudioRunView;
  const card = await mount(refundCard(view));
  const field = card.querySelector<HTMLInputElement>('input[data-field="/amount"]');
  expect(field?.value).toBe("84");
  const labels = [...card.querySelectorAll("label, dt")].filter((element) => element.textContent?.trim().toLowerCase() === "amount");
  expect(labels).toHaveLength(1);
});
