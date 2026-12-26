// @vitest-environment jsdom
// An approval step that declares its own `input` shows that under "What you are approving"; the step before it is what led
// there. One that declares none still shows the output it was handed. No server and no model.
import type {
  StudioClient,
  StudioGraphDocument,
  StudioInterrupt,
  StudioRunView,
} from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLooksOnly } from "../run/reader-words.js";
import { DecisionCard } from "./DecisionCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = {
    connection: { call: (request: (api: StudioClient) => unknown) => request({} as StudioClient) },
    epoch: 1,
    gate: { kind: "ready" },
  };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({
  useWaiting: () => ({ pending: [], known: {}, record: () => undefined }),
}));

const LETTER = "Thanks for getting in touch, we're looking into your request.";
const rent = {
  id: "run_1:approval:rent",
  runId: "run_1",
  threadId: "thread_1",
  entryId: "fair",
  workflowId: "fair",
  checkpointId: "cp",
  kind: "approval",
  nodeId: "rent",
  key: "rent",
  label: "Rent agreed",
  reason: "Is this rent right?",
  input: { stall: "Waffles", days: 3, rent: 2268 },
  answerSchema: null,
  breakpoint: null,
  tool: null,
  decisions: ["approve", "reject"],
  status: "pending",
  resolution: null,
  createdAt: "2026-12-26T03:00:00.000Z",
  updatedAt: "2026-12-26T03:00:00.000Z",
  expiresAt: null,
} as unknown as StudioInterrupt;
const view = {
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", output: "Waffles, three days" },
    { nodeId: "letter", kind: "agent", status: "succeeded", output: LETTER },
    { nodeId: "rent", kind: "approval", status: "waiting" },
  ],
} as unknown as StudioRunView;
const graph = (config: object | null) =>
  ({
    nodes: [{ id: "rent", kind: "approval", config }],
    edges: [],
  }) as unknown as StudioGraphDocument;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  setLooksOnly(false);
  await act(async () => root.unmount());
  host.remove();
});
const show = (interrupt: StudioInterrupt, map: StudioGraphDocument | undefined) =>
  act(async () =>
    root.render(
      <DecisionCard
        interrupt={interrupt}
        asker="Rent agreed"
        view={view}
        title={(id) => (id === "letter" ? "Write to the stall" : id)}
        onDecided={() => undefined}
        onSelectNode={() => undefined}
        canOpenRecord={false}
        mayTakeFocus={() => false}
        graph={map}
      />,
    ),
  );
const text = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? undefined;

it("shows the step's own input as what is approved, and the letter before it as what led there", async () => {
  await show(rent, graph({ approvalId: "rent", input: { stall: "{{input.stall}}" } }));
  expect(text("decision-approving")).toMatch(/^What you are approving/);
  for (const value of ["Waffles", "3", "2268"]) expect(text("decision-approving")).toContain(value);
  expect(text("decision-approving")).not.toContain("looking into your request");
  expect(text("decision-led")).toContain(`What led here: Write to the stall said: ${LETTER}`);
});

it("does not tell a reader who can only look that they approve it", async () => {
  setLooksOnly(true);
  await show(rent, graph({ approvalId: "rent", input: { stall: "{{input.stall}}" } }));
  expect(text("decision-approving")).toMatch(/^What is to be decided on/);
  expect(text("decision-approving")).toContain("Waffles");
});

it("still shows the output it was handed when the step declares no input, or the map is not there", async () => {
  for (const map of [graph({ approvalId: "rent" }), graph(null), undefined]) {
    await show({ ...rent, input: LETTER } as StudioInterrupt, map);
    expect(text("decision-approving")).toContain(
      "What you are approving (from Write to the stall)",
    );
    expect(text("decision-approving")).toContain("looking into your request");
    expect(text("decision-led")).toBeUndefined();
  }
});
