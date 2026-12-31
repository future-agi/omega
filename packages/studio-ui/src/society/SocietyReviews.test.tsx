// @vitest-environment jsdom
// The decisions of the Studio review and the remote board on the page. The server is scripted;
// packages/studio/src/society/review-routes.test.ts runs both against the real one.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StudioSocietyReviewDecision,
  StudioSocietyReviewList,
} from "@omega/studio-protocol/client";

type Review = StudioSocietyReviewList["reviews"][number];
const entry = (
  id: string,
  verdict: Review["entries"][number]["verdict"],
): Review["entries"][number] => ({
  id,
  memberId: `member-${id}`,
  verdict,
  decision: "pending",
  rollup: id,
  changes: [{ path: `${id}.txt`, change: "changed" }],
});
const REVIEW: Review = {
  runId: "run-1",
  createdAt: "2026-12-31T00:00:00.000Z",
  applied: [],
  entries: [entry("f", "failed"), entry("u", "unverified"), entry("v", "verified")],
};
const decided = (accept: readonly string[], reject: readonly string[]): Review => ({
  ...REVIEW,
  entries: REVIEW.entries.map((item) => ({
    ...item,
    decision: accept.includes(item.id)
      ? "accepted"
      : reject.includes(item.id)
        ? "rejected"
        : "pending",
  })),
});

const api = vi.hoisted(() => ({
  societyReviews: vi.fn(),
  decideSocietyReview: vi.fn(),
  openSwarmBoard: vi.fn(),
}));
const session = vi.hoisted(() => ({ capabilities: [] as string[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => ({
    epoch: 1,
    connection: { api, info: { capabilities: session.capabilities } },
  }),
}));
const { SocietyReviews } = await import("./SocietyReviews.js");
const { SwarmHubBoard } = await import("./SwarmHubBoard.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
  session.capabilities = [];
  api.societyReviews.mockResolvedValue({ reviews: [REVIEW] });
  api.decideSocietyReview.mockImplementation(
    async (_run: string, decision: StudioSocietyReviewDecision) => {
      const accept = [
        ...(decision.accept ?? []),
        ...(decision.acceptVerified === true ? ["v"] : []),
      ];
      return {
        review: decided(accept, decision.reject ?? []),
        applied: accept.map((id) => `${id}.txt`),
        waiting: [],
        withheld: [],
        notApplied: [],
        kept: true,
      };
    },
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const row = (id: string): HTMLElement => host.querySelector(`[data-member-id="member-${id}"]`)!;
const button = (scope: Element, name: string): HTMLButtonElement =>
  [...scope.querySelectorAll("button")].find((item) => item.textContent === name)!;
const press = (item: HTMLButtonElement) => act(async () => item.click());
const status = (): string | null | undefined =>
  host.querySelector('[data-testid="society-review-status"]')?.textContent;

describe("the review of a society's changes in Studio", () => {
  it("shows each result with its files, failed first, and sends a decision to the server", async () => {
    await act(async () => root.render(<SocietyReviews refresh="a" />));
    expect(
      [...host.querySelectorAll("[data-verdict]")].map((item) => item.getAttribute("data-verdict")),
    ).toEqual(["failed", "unverified", "verified"]);
    expect(row("u").textContent).toContain("u.txt (changed)");
    await press(button(row("u"), "Reject"));
    expect(api.decideSocietyReview).toHaveBeenCalledExactlyOnceWith("run-1", { reject: ["u"] });
    expect(row("u").dataset.decision).toBe("rejected");
    expect(button(row("u"), "Accept").disabled).toBe(true);
    expect(status()).toContain("0 files applied");
  });

  it("shows where a link leads, and which change is never applied", async () => {
    const changes: Review["entries"][number]["changes"] = [
      { path: "tools", change: "changed", linkTarget: ".git/hooks", refused: "it leads to .git" },
      { path: "docs", change: "added", linkTarget: "site" },
    ];
    api.societyReviews.mockResolvedValue({
      reviews: [{ ...REVIEW, entries: [{ ...entry("u", "unverified"), changes }] }],
    });
    await act(async () => root.render(<SocietyReviews refresh="a" />));
    expect(row("u").textContent).toContain(
      "tools → .git/hooks (changed, never applied: it leads to .git), docs → site (new)",
    );
  });

  it("asks for the verified results by their verdict, never for named ones", async () => {
    await act(async () => root.render(<SocietyReviews refresh="a" />));
    await press(button(host, "Accept verified"));
    expect(api.decideSocietyReview).toHaveBeenCalledExactlyOnceWith("run-1", {
      acceptVerified: true,
    });
    expect([row("f"), row("u"), row("v")].map((item) => item.dataset.decision)).toEqual([
      "pending",
      "pending",
      "accepted",
    ]);
  });

  it("leaves a result undecided when the server refuses, and says why", async () => {
    api.decideSocietyReview.mockRejectedValue(new Error("the staged copy changed"));
    await act(async () => root.render(<SocietyReviews refresh="a" />));
    await press(button(row("v"), "Accept"));
    expect(row("v").dataset.decision).toBe("pending");
    expect(button(row("v"), "Accept").disabled).toBe(false);
    expect(status()).toBe("The decision did not go through: the staged copy changed");
  });

  it("looks again when a run ended or the page comes back, and shows nothing without a review", async () => {
    api.societyReviews.mockResolvedValue({ reviews: [] });
    await act(async () => root.render(<SocietyReviews refresh="a" />));
    expect(host.innerHTML).toBe("");
    await act(async () => root.render(<SocietyReviews refresh="b" />));
    api.societyReviews.mockResolvedValue({ reviews: [REVIEW] });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(api.societyReviews).toHaveBeenCalledTimes(3);
    expect(row("f")).not.toBeNull();
  });
});

describe("the remote swarm on the Society screen", () => {
  const board = () => host.querySelector<HTMLElement>('[data-testid="swarm-hub-board"]');
  const frame = (memberId: string): string =>
    `id: s:1\nevent: agent.task.progress\ndata: ${JSON.stringify({
      protocol: "omega-society-tree-event/v0",
      runId: "s",
      sequence: 1,
      timestamp: "2026-12-31T00:00:00.000Z",
      kind: "agent.task.progress",
      nodeId: "team",
      metadata: { memberId, taskId: memberId, pool: "vms", placement: "remote" },
    })}\n\n`;

  it("asks for no board when Studio is connected to no hub", async () => {
    await act(async () => root.render(<SwarmHubBoard />));
    expect(board()).toBeNull();
    expect(api.openSwarmBoard).not.toHaveBeenCalled();
  });

  it("shows the hub's members with the pool that runs each", async () => {
    session.capabilities = ["swarm-board"];
    api.openSwarmBoard.mockImplementation(
      async (_id: string | undefined, signal: AbortSignal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame("far-away")));
              signal.addEventListener("abort", () => controller.error(new Error("stopped")));
            },
          }),
        ),
    );
    await act(async () => root.render(<SwarmHubBoard />));
    await act(async () =>
      vi
        .waitFor(
          () =>
            expect(host.querySelector('[data-testid="society-member-placement"]')).not.toBeNull(),
          { timeout: 5_000 },
        )
        .catch(() => undefined),
    );
    expect(host.querySelector('[data-testid="society-member-placement"]')?.textContent).toBe(
      "vms · remote",
    );
    expect(board()!.dataset.connection).toBe("live");
  });

  it("says what to check when the hub refuses", async () => {
    session.capabilities = ["swarm-board"];
    api.openSwarmBoard.mockResolvedValue(new Response("no", { status: 409 }));
    await act(async () => root.render(<SwarmHubBoard />));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(host.querySelector('[data-testid="swarm-hub-state"]')?.textContent).toContain(
      "OMEGA_SWARM_HUB_URL",
    );
  });
});
