// @vitest-environment jsdom
// Deterministic fixtures only: a long name the server capped reads whole in the chip's title and accessible name with one
// note, and the run record names each actor as "Name (id)", or by the bare id when no name is known.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCaller, StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { CallerChip } from "../app/CallerChip.js";

const FULL = "Maximiliana Theodora Wilhelmina Beauregard-Featherstonehaugh of Great Snoring Jr";
const CAPPED = `${[...FULL].slice(0, 63).join("")}…`;
const caller: StudioCaller = { name: CAPPED, kind: "user", id: "member-long" };

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined, signOut: () => undefined },
    epoch: 1, gate: { kind: "ready", info: { server: { name: "omega serve" }, capabilities: [], caller: null as unknown } }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session, useOptionalConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: async () => ({ ok: true, length: 3 })
}));

function row(seq: number, actor: string, detail: Record<string, unknown> = {}): StudioListedReceipt {
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-01-01T00:00:00Z", actor,
    action: "thread.create", operationId: "createThread", summary: "Sent a message", runId: null, threadId: "thread",
    interruptId: null, detail, previousHash: null, hash: `sha256:${"a".repeat(64)}`
  } as unknown as StudioListedReceipt;
}
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  f.session.gate.info.caller = caller;
  f.list.mockReset().mockResolvedValue({ receipts: [row(3, "user:member-long"), row(2, "user:ada", { actorName: "Someone Else" }), row(1, "user:bob")], total: 3 });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("long and recorded names", () => {
  it("reads a capped name whole with one note in the chip, and names record actors as Name (id)", async () => {
    await act(async () => root.render(<><CallerChip /><AuditDrawer close={() => undefined} entryId="entry" runId="run"
      threadId="thread" run={undefined} focus={undefined} /></>));
    const chip = host.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!;
    const said = `Signed in as ${CAPPED} (shortened by the server). What you may do`;
    expect(chip.getAttribute("title")).toBe(said);
    expect(chip.getAttribute("aria-label")).toBe(said);
    const who = [...host.querySelectorAll(".receipt-who")].map((item) => (item.textContent ?? "").split(" · ")[0]);
    // A name a record carries is not trusted: only the signed-in caller is named.
    expect(who).toEqual([`${CAPPED} (member-long)`, "ada", "bob"]);
  });
});
